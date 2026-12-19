import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { openDb, type Db } from "../src/server/db";
import { MIGRATIONS } from "../src/server/migrations";
import { FakeStorage, setup } from "./harness";

const server = process.env.TAPRY_DISPOSABLE_PG_URL;

it.skipIf(!server)("applies migration 52 to a populated PostgreSQL clone under the train lock policy", async () => {
  const endpoint = new URL(server!);
  if (!["postgres:", "postgresql:"].includes(endpoint.protocol) ||
      !["127.0.0.1", "[::1]"].includes(endpoint.hostname) || !endpoint.port ||
      !/^\/tapry_(?:disposable|qual|test)(?:_[a-z0-9]+)*$/.test(endpoint.pathname) ||
      endpoint.search || endpoint.hash) {
    throw new Error("Migration audit requires an explicit disposable PostgreSQL loopback database");
  }
  const admin = new pg.Client({ connectionString: endpoint.href });
  const id = randomUUID().replaceAll("-", "");
  const source = "migration_source_" + id;
  const clone = "migration_clone_" + id;
  const url = (database: string) => new URL("/" + database, endpoint).href;
  const snapshot = (db: Db) => db.query(`
    SELECT
      (SELECT jsonb_agg(jsonb_build_array(id, status, processing, revision) ORDER BY id) FROM recordings) AS recordings,
      (SELECT jsonb_agg(jsonb_build_array(id, storage_key, bytes) ORDER BY id) FROM outputs) AS outputs,
      (SELECT jsonb_agg(jsonb_build_array(id, recording_id, status) ORDER BY id) FROM jobs) AS jobs
  `);
  expect(MIGRATIONS[51]).toContain("CREATE TABLE processing_output_cleanup");
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${source}"`);
    const pending = MIGRATIONS.splice(51);
    let prior: unknown;
    try {
      const f = await setup(new FakeStorage(), { dbUrl: url(source) });
      try {
        await f.db.query(
          "UPDATE recordings SET status = 'stopped', stopped_at = $2, processing = 'ready', revision = 1, processed_at = now() WHERE id = $1",
          [f.recordingId, f.now() + 1000],
        );
        await f.db.query(`
          INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes)
          SELECT 'out_fixture_' || n, $1, 'combined', 'fixture.wav', 'audio/wav', $2 || '/' || n, 1234
          FROM generate_series(1, 100) n`, [f.recordingId, `outputs/${f.sessionId}/${f.recordingId}`]);
        await f.db.query("INSERT INTO jobs (id, type, recording_id, status) VALUES ('job_fixture', 'process_recording', $1, 'done')", [f.recordingId]);
        expect(await f.db.query("SELECT max(version) AS version FROM schema_migrations")).toEqual([{ version: 51 }]);
        prior = await snapshot(f.db);
      } finally {
        await f.db.close();
      }
    } finally {
      MIGRATIONS.push(...pending);
    }
    await admin.query(`CREATE DATABASE "${clone}" TEMPLATE "${source}"`);

    const observer = new pg.Client({ connectionString: url(clone) });
    const blocker = new pg.Client({ connectionString: url(clone) });
    await observer.connect();
    try {
      await blocker.connect();
      await blocker.query("BEGIN");
      try {
        // Blocks CREATE INDEX, while the observer can inspect the catalog.
        await blocker.query("LOCK TABLE outputs IN ROW EXCLUSIVE MODE");
        const started = Date.now();
        const outcome = await Promise.race([
          openDb(url(clone)).then(async (opened) => { await opened.close(); return "unexpected success"; }, (err) => err),
          delay(8000, "migration did not time out", { ref: false }).then((message) => new Error(message)),
        ]);
        expect(outcome).toMatchObject({ message: expect.stringContaining("Migration 52 timed out"), cause: { code: "55P03" } });
        expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
        expect((await observer.query("SELECT max(version) AS version FROM schema_migrations")).rows).toEqual([{ version: 51 }]);
        expect((await observer.query("SELECT to_regclass('processing_output_cleanup') AS queue")).rows).toEqual([{ queue: null }]);
      } finally {
        await blocker.end();
      }

      const upgraded = await openDb(url(clone));
      try {
        expect(await snapshot(upgraded)).toEqual(prior);
        expect(await upgraded.query("SELECT version FROM schema_migrations ORDER BY version")).toEqual(
          Array.from({ length: MIGRATIONS.length }, (_, i) => ({ version: i + 1 })),
        );
        expect(await upgraded.query("SELECT * FROM processing_output_cleanup")).toEqual([]);
        for (const [jobId, claimTime] of [["job_fixture", null], [null, "2026-01-01T00:00:00Z"]]) {
          await expect(upgraded.query(
            `INSERT INTO processing_output_cleanup (storage_key, recording_id, job_id, claimed_at)
             VALUES ('unpaired-stage', 'fixture', $1, $2)`, [jobId, claimTime],
          )).rejects.toMatchObject({ code: "23514" });
        }
        expect(await upgraded.query("SELECT indexname FROM pg_indexes WHERE indexname = 'outputs_storage_key_idx'")).toEqual([{ indexname: "outputs_storage_key_idx" }]);
        expect(await upgraded.query("SHOW lock_timeout")).toEqual([{ lock_timeout: "0" }]);
      } finally {
        await upgraded.close();
      }
      const reopened = await openDb(url(clone));
      try {
        expect(await snapshot(reopened)).toEqual(prior);
        expect(await reopened.query("SELECT version FROM schema_migrations WHERE version = 52")).toEqual([{ version: 52 }]);
      } finally {
        await reopened.close();
      }
    } finally {
      await observer.end();
    }
  } finally {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${clone}" WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS "${source}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }
}, 30_000);
