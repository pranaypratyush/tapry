import { MIGRATIONS } from "./migrations";

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** The few things the server needs from Postgres. Implemented by node-postgres and PGlite. */
export interface Db extends Queryable {
  /** Runs fn on one connection inside BEGIN/COMMIT; rolls back if it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** A dedicated connection for migrations, with application query deadlines disabled. */
  openMigrationConnection?(): Promise<Db>;
  close(): Promise<void>;
}

const INT8_OID = 20;
const PG_STATEMENT_TIMEOUT_MS = 30_000;
const PG_QUERY_TIMEOUT_MS = PG_STATEMENT_TIMEOUT_MS + 5000;

/**
 * postgres://… → node-postgres pool (production, Docker Compose).
 * pglite://<dir> or unset → embedded PGlite on disk (dev without Docker).
 * pglite://memory → in-memory PGlite (tests).
 */
export async function openDb(url: string | undefined): Promise<Db> {
  const db = url?.startsWith("postgres") ? await openPg(url) : await openPglite(url ?? "pglite://.data/pglite");
  try {
    await migrate(db);
    return db;
  } catch (error) {
    await db.close().catch(() => {});
    throw error;
  }
}

async function openPg(url: string, migration = false): Promise<Db> {
  const pg = (await import("pg")).default;
  // BIGINT columns hold millisecond timestamps, well inside Number's safe range.
  const types = {
    getTypeParser: ((oid: number, format?: "text") =>
      oid === INT8_OID ? Number : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
  };
  const pool = new pg.Pool({
    connectionString: url,
    types,
    connectionTimeoutMillis: 5000,
    ...(migration
      ? { max: 1 }
      : { statement_timeout: PG_STATEMENT_TIMEOUT_MS, query_timeout: PG_QUERY_TIMEOUT_MS }),
  });
  // An idle connection can disappear during a restart or network interruption.
  pool.on("error", (err) => console.error("[db] idle PostgreSQL connection failed:", err.message));
  return {
    openMigrationConnection: migration ? undefined : () => openPg(url, true),
    query: async <T,>(sql: string, params?: unknown[]) => (await pool.query(sql, params)).rows as T[],
    async transaction(fn) {
      const client = await pool.connect();
      let connectionError: Error | undefined;
      let rollbackFailed = false;
      const onConnectionError = (err: Error) => { connectionError ??= err; };
      client.on("error", onConnectionError);
      const query: Queryable["query"] = async <T,>(sql: string, params?: unknown[]) => {
        if (connectionError) throw connectionError;
        try {
          return (await client.query(sql, params)).rows as T[];
        } catch (err) {
          // pg's client-side deadline rejects the caller while the statement may
          // still be active. No further commands are safe on that connection.
          if (err instanceof Error && err.message === "Query read timeout" && !("code" in err)) {
            onConnectionError(err);
          }
          throw err;
        }
      };
      try {
        // After waiting for a row lock, later statements must see the preceding
        // holder's commits. In particular, retention verifies chunks after locking.
        await query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const result = await fn({ query });
        await query("COMMIT");
        return result;
      } catch (err) {
        if (!connectionError) await query("ROLLBACK").catch(() => { rollbackFailed = true; });
        throw err;
      } finally {
        client.removeListener("error", onConnectionError);
        client.release(connectionError ?? rollbackFailed);
      }
    },
    close: () => pool.end(),
  };
}

async function openPglite(url: string): Promise<Db> {
  const { PGlite, types } = await import("@electric-sql/pglite");
  const dir = url.replace(/^pglite:\/\//, "");
  // PGlite creates the database folder but not its parents (a fresh install has no .data/).
  if (dir !== "memory") (await import("node:fs")).mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir === "memory" ? undefined : dir, { parsers: { [types.INT8]: Number } });
  return {
    query: async <T,>(sql: string, params?: unknown[]) => (await pg.query<T>(sql, params)).rows,
    transaction: (fn) =>
      pg.transaction((tx) => fn({ query: async <T,>(sql: string, params?: unknown[]) => (await tx.query<T>(sql, params)).rows })),
    close: () => pg.close(),
  };
}

// The web server and workers can start at the same time. Every migration step takes this
// advisory lock, so they migrate one after another; whoever comes second sees the work done.
// (Even CREATE TABLE IF NOT EXISTS isn't safe when two sessions run it concurrently.)
const MIGRATION_LOCK = 7472736; // arbitrary key: "migrations"

async function migrationTransaction(db: Db, step: string, run: (tx: Queryable) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      // Migrators wait for each other first. A backup or open transaction can
      // only block a subsequent DDL lock for three seconds.
      await tx.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
      await tx.query("SET LOCAL lock_timeout = '3s'");
      await run(tx);
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
      throw new Error(
        `${step} timed out waiting for a database lock. Stop the other Tapry services, ` +
          "let backups and open database transactions finish. Web retries on its next health check; " +
          "restart the worker if it exited and does not restart automatically.",
        { cause: error },
      );
    }
    throw error;
  }
}

/** Applies pending migrations. Safe to call again (and from several processes at once). */
export async function migrate(db: Db) {
  const connection = await db.openMigrationConnection?.();
  try {
    await applyMigrations(connection ?? db);
  } finally {
    await connection?.close();
  }
}

async function applyMigrations(db: Db) {
  await migrationTransaction(db, "Migration setup", async (tx) => {
    await tx.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  });
  for (const [i, sql] of MIGRATIONS.entries()) {
    const version = i + 1;
    await migrationTransaction(db, `Migration ${version}`, async (tx) => {
      const [done] = await tx.query("SELECT 1 FROM schema_migrations WHERE version = $1", [version]);
      if (done) return;
      for (const statement of sql.split(/;\s*$/m).filter((s) => s.trim())) await tx.query(statement);
      await tx.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
    });
  }
}
