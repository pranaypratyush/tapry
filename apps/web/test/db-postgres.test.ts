import { randomUUID } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { createApiHandlers } from "../src/server/api";
import { migrate, openDb } from "../src/server/db";
import { MIGRATIONS } from "../src/server/migrations";

// Run against a disposable instance, as with retention-postgres.test.ts.
const url = process.env.TAPRY_DISPOSABLE_PG_URL;

it.skipIf(!url)("recovers after PostgreSQL terminates an idle pooled connection", async () => {
  const db = await openDb(url);
  const admin = new pg.Client({ connectionString: url });
  const log = vi.spyOn(console, "error");
  try {
    await admin.connect();
    const [backend] = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    expect((await admin.query("SELECT pg_terminate_backend($1) AS terminated", [backend!.pid])).rows)
      .toEqual([{ terminated: true }]);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(
      expect.stringContaining("idle PostgreSQL connection"),
      expect.stringContaining("terminating connection"),
    ));
    const [peer] = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    expect(peer!.pid).not.toBe(backend!.pid);
  } finally {
    log.mockRestore();
    await admin.end();
    await db.close();
  }
});

it.skipIf(!url)("bounds a stalled PostgreSQL statement and rolls the transaction back", async () => {
  const db = await openDb(url);
  try {
    await expect(db.query("SELECT 1 AS n")).resolves.toEqual([{ n: 1 }]);
    await db.query("CREATE TEMP TABLE bounds_probe (n integer)");
    const started = performance.now();
    await expect(db.transaction(async (tx) => {
      await tx.query("INSERT INTO bounds_probe VALUES (1)");
      await tx.query("SELECT pg_sleep(33)");
    })).rejects.toMatchObject({ code: "57014", message: expect.stringContaining("statement timeout") });
    expect(performance.now() - started).toBeLessThan(33_000);
    await expect(db.query("SELECT n FROM bounds_probe")).resolves.toEqual([]);
  } finally {
    await db.close();
  }
}, 40_000);

it.skipIf(!url)("allows migration statements and advisory waits beyond the application deadlines", async () => {
  const database = "migration_deadline_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Client({ connectionString: url });
  const fixture = new URL("/" + database, url).href;
  const opened: Awaited<ReturnType<typeof openDb>>[] = [];
  const slowSql = "SELECT pg_sleep(38)";
  const version = MIGRATIONS.length + 1;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    const cached = await openDb(fixture);
    opened.push(cached);
    MIGRATIONS.push(`${slowSql};\nCREATE TABLE migration_deadline_probe (id integer);`);
    try {
      // The existing handle exercises the hot-reload path. Its successor
      // starts up while the first migrator holds the advisory lock.
      const first = migrate(cached);
      void first.catch(() => {});
      await vi.waitFor(async () => {
        const { rows } = await admin.query(
          "SELECT state FROM pg_stat_activity WHERE datname = $1 AND query = $2", [database, slowSql],
        );
        expect(rows).toEqual([{ state: "active" }]);
      });
      const waitingAt = performance.now();
      const second = openDb(fixture).then((db) => { opened.push(db); return db; });
      const both = Promise.all([first, second]);
      void both.catch(() => {});
      try {
        await vi.waitFor(async () => {
          const { rows } = await admin.query(
            "SELECT wait_event FROM pg_stat_activity WHERE datname = $1 AND wait_event = 'advisory'", [database],
          );
          expect(rows).toEqual([{ wait_event: "advisory" }]);
        });
      } catch (err) {
        await both.catch(() => {});
        throw err;
      }
      const [, fresh] = await both;
      expect(performance.now() - waitingAt).toBeGreaterThan(35_000);
      for (const db of [cached, fresh]) {
        expect(await db.query("SHOW statement_timeout")).toEqual([{ statement_timeout: "30s" }]);
        expect(await db.query("SHOW lock_timeout")).toEqual([{ lock_timeout: "0" }]);
        expect(await db.query("SELECT version FROM schema_migrations WHERE version = $1", [version]))
          .toEqual([{ version }]);
      }
    } finally {
      MIGRATIONS.pop();
    }
  } finally {
    try {
      await Promise.all(opened.map((db) => db.close()));
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }
}, 80_000);

it.skipIf(!url)("returns a clear retryable response for a cancelled PostgreSQL statement", async () => {
  const db = await openDb(url);
  try {
    const api = createApiHandlers(async () => {
      await db.transaction(async (tx) => {
        await tx.query("SET LOCAL statement_timeout = '25ms'");
        await tx.query("SELECT pg_sleep(1)");
      });
      throw new Error("Expected PostgreSQL to cancel the statement");
    });
    const res = await api.listStudios(new Request("http://localhost/api/studios"), {});
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "database_query_cancelled",
      message: "The database cancelled the request. Try again.",
    });
  } finally {
    await db.close();
  }
});

it.skipIf(!url)("bounds a connection whose startup handshake never responds", async () => {
  const server = createServer((socket) => {
    socket.resume();
    // Baseline escape hatch: close the test peer after the expected deadline.
    void sleep(7000, undefined, { ref: false }).then(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a loopback TCP port");
  try {
    await expect(openDb(`postgres://unused@127.0.0.1:${address.port}/unused`))
      .rejects.toThrow(/connection timeout|timeout expired/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10_000);

it.skipIf(!url)("discards the checked-out connection when a query response is lost", async () => {
  const address = new URL(url!);
  const { port, hostname } = address;
  const sockets = new Map<Socket, Socket>();
  const proxy = createServer((downstream) => {
    const upstream = connect(Number(port || 5432), hostname);
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.on("close", () => {
      sockets.delete(downstream);
      upstream.destroy();
    });
    upstream.on("end", () => downstream.end());
    sockets.set(downstream, upstream);
    downstream.pipe(upstream).pipe(downstream);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const bound = proxy.address();
  if (!bound || typeof bound === "string") throw new Error("expected a loopback TCP port");
  address.hostname = "127.0.0.1";
  address.port = String(bound.port);
  const admin = new pg.Client({ connectionString: url });
  let db: Awaited<ReturnType<typeof openDb>> | undefined;
  let work: Promise<unknown> | undefined;
  try {
    await admin.connect();
    db = await openDb(address.toString());
    const [before] = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    work = db.transaction(async (tx) => {
      expect(sockets.size).toBe(1);
      for (const [downstream, upstream] of sockets) upstream.unpipe(downstream);
      await tx.query("SELECT pg_sleep(60)");
    }).catch((error: unknown) => error);
    // Wait for the real server to accept the statement before advancing the client clock.
    let queryStarted = false;
    for (let i = 0; i < 100 && !queryStarted; i++) {
      const { rows } = await admin.query("SELECT query FROM pg_stat_activity WHERE pid = $1 AND state = 'active'", [before!.pid]);
      queryStarted = rows[0]?.query === "SELECT pg_sleep(60)";
      if (!queryStarted) await sleep(20);
    }
    expect(queryStarted).toBe(true);
    await vi.advanceTimersByTimeAsync(35_000);
    await expect(Promise.race([work, sleep(1000, new Error("client waited for a lost response"), { ref: false })]))
      .resolves.toMatchObject({ message: "Query read timeout" });
    vi.useRealTimers();
    const [after] = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    expect(after!.pid).not.toBe(before!.pid);
  } finally {
    vi.useRealTimers();
    for (const [downstream, upstream] of sockets) {
      downstream.destroy();
      upstream.destroy();
    }
    await work;
    await db?.close();
    await admin.end();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
