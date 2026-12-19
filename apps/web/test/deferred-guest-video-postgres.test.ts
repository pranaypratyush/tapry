import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { chunkStorageKey } from "@tapry/shared";
import { probeStreams, renderRecording } from "@tapry/worker";
import type { User } from "../src/server/auth";
import { openDb, type Db, type Queryable } from "../src/server/db";
import { JobRunner, type JobRunnerOptions } from "../src/server/jobs";
import { MIGRATIONS } from "../src/server/migrations";
import { ProcessingService } from "../src/server/processing";
import { FakeStorage, sha256 } from "./harness";
import { failGuestPublication, type InsertedGuestOutput } from "./deferred-publication";

vi.mock("@tapry/worker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tapry/worker")>();
  return { ...actual, renderRecording: vi.fn(actual.renderRecording), probeStreams: vi.fn(actual.probeStreams) };
});

const serverUrl = process.env.TAPRY_DISPOSABLE_PG_URL;
const legacyMigrationCount = 43; // 14209d59, the last revision before the deferred work table.
const legacyMigrationDigest = "8ca08f16a234b1ba9043eede58bbd11f46e904395d7af456bdc4ca3e094787b0";
const studioId = "qualification-studio";
const sessionId = "qualification-session";
const guestId = "qualification-guest";
const owner: User = {
  id: "qualification-owner", accountId: "qualification-owner",
  email: "owner@example.test", name: "Owner", isAdmin: false, emailVerified: true,
};
const recipe = {
  selection: { version: 1, mode: "combined-first" },
  videoQuality: "720p", frameRate: "24", levelLoudness: false, applyFilters: false, deferredGuestIds: [guestId],
};

function disposableUrl(value: string) {
  let url: URL | undefined;
  try { url = new URL(value); } catch {}
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      !url.port || !url.username || !/^\/tapry_(?:disposable|qual|test)(?:_[a-z0-9]+)*$/.test(url.pathname) || url.search || url.hash) {
    throw new Error("Disposable PostgreSQL URL required: loopback, explicit port, and a tapry_qual/test/disposable database");
  }
  return url;
}

async function withDatabase<T>(body: (fixture: {
  url: URL; open: () => Promise<Db>; storage: FakeStorage;
}) => Promise<T>): Promise<T> {
  const url = disposableUrl(serverUrl!);
  const admin = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  const name = `g5_deferred_${randomUUID().replaceAll("-", "")}`;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    url.pathname = `/${name}`;
    url.searchParams.set("options", "-c statement_timeout=10000");
    const pools: Db[] = [];
    try {
      return await body({
        url, storage: new FakeStorage(),
        open: async () => {
          const db = await openDb(url.href);
          pools.push(db);
          return db;
        },
      });
    } finally {
      const closed = await Promise.allSettled(pools.map((db) => db.close()));
      try {
        for (const result of closed) if (result.status === "rejected") throw result.reason;
        // The pool can finish closing before PostgreSQL processes its clients' disconnects.
        await expect.poll(async () => {
          const { rows: [row] } = await admin.query<{ connected: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = $1) AS connected", [name],
          );
          return row!.connected;
        }, { timeout: 4000, interval: 10 }).toBe(false);
        await admin.query(`DROP DATABASE "${name}"`);
      } catch (error) {
        await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
        throw error;
      }
    }
  } finally {
    await admin.end();
  }
}

async function applyMigrationPrefix(db: Queryable, count: number) {
  // Seed the legacy fixture without paying a disk flush for each setup statement.
  await db.query("BEGIN");
  try {
    await db.query("CREATE TABLE schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const [i, migration] of MIGRATIONS.slice(0, count).entries()) {
      for (const statement of migration.split(/;\s*$/m).filter((s) => s.trim())) await db.query(statement);
      await db.query("INSERT INTO schema_migrations (version) VALUES ($1)", [i + 1]);
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function seedSession(db: Queryable) {
  await db.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Owner', 'unused')", [owner.id, owner.email]);
  await db.query("INSERT INTO studios (id, owner_id, name, invite_code) VALUES ($1, $2, 'Qualification', 'qualification-code')", [studioId, owner.id]);
  await db.query("INSERT INTO sessions (id, studio_id) VALUES ($1, $2)", [sessionId, studioId]);
  await db.query("INSERT INTO participants (id, session_id, display_name, role, token_hash) VALUES ($1, $2, 'Guest', 'guest', 'unused')", [guestId, sessionId]);
}

async function seedPublication(db: Queryable, storage: FakeStorage, id: string, legacy = false) {
  const track = `track-${id}`;
  const rawKey = chunkStorageKey(sessionId, track, 0);
  const combinedKey = `outputs/${sessionId}/${id}/combined.mp4`;
  await db.query(
    `INSERT INTO recordings (id, session_id, status, processing, started_at, stopped_at, revision, processed_at, processing_started_at)
     VALUES ($1, $2, 'stopped', 'ready', 1000, 2000, 1, now(), now() - interval '30 minutes')`, [id, sessionId],
  );
  await db.query(
    `INSERT INTO tracks (id, session_id, recording_id, participant_id, kind, mime_type, status, started_at, stopped_at, last_seq)
     VALUES ($1, $2, $3, $4, 'video', 'video/webm', 'complete', 1000, 2000, 0)`, [track, sessionId, id, guestId],
  );
  const source = "input video";
  storage.put(rawKey, source);
  await db.query(
    `INSERT INTO chunks (track_id, seq, start_ts, end_ts, bytes, sha256, storage_key, committed_at)
     VALUES ($1, 0, 1000, 2000, $2, $3, $4, now() - interval '1 hour')`, [track, source.length, sha256(source), rawKey],
  );
  const combined = "combined video";
  storage.put(combinedKey, combined, "video/mp4");
  await db.query(
    `INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes)
     VALUES ($1, $2, 'combined', 'Combined.mp4', 'video/mp4', $3, $4)`, [`mix-${id}`, id, combinedKey, combined.length],
  );
  if (legacy) {
    const key = `outputs/${sessionId}/${id}/guest.mp4`;
    storage.put(key, "guest video", "video/mp4");
    await db.query(
      `INSERT INTO outputs (id, recording_id, participant_id, track_id, kind, file_name, content_type, storage_key, bytes)
       VALUES ($1, $2, $3, $4, 'video', 'Guest - video.mp4', 'video/mp4', $5, 11)`, [`guest-${id}`, id, guestId, track, key],
    );
  } else {
    await db.query("UPDATE recordings SET published_guest_video_recipe = $2 WHERE id = $1", [id, recipe]);
  }
  return { rawKey, combinedKey };
}

const enqueue = (db: Db, storage: FakeStorage, id: string) =>
  new ProcessingService(db, storage).enqueueDeferredGuestVideo(owner, studioId, id, 1, guestId);
const runner = (db: Db, storage: FakeStorage, opts: Partial<JobRunnerOptions> = {}) =>
  new JobRunner(db, storage, { ffmpeg: "unused", ffprobe: "unused", deferredGuestVideo: true, ...opts });

function stageGuestRender() {
  vi.mocked(probeStreams).mockResolvedValueOnce(["video"]);
  vi.mocked(renderRecording).mockImplementationOnce(async ([track], opts) => {
    await mkdir(opts.workDir, { recursive: true });
    const path = join(opts.workDir, "guest.mp4");
    await writeFile(path, "rendered guest video");
    return [{ path, kind: "video", participantId: track!.participantId, trackId: track!.trackId,
      fileName: "Guest - video.mp4", contentType: "video/mp4", durationMs: 1000 }];
  });
}
const work = (db: Db, id: string) => db.query(
  "SELECT state, attempts FROM deferred_guest_video_work WHERE recording_id = $1", [id],
);

type Claim = { job: { id: string; attempts: number; claimed_at: string }; source: unknown };
type Internals = {
  claimDeferredGuestVideo(): Promise<Claim | null>;
  retireDeferredStage(tx: Queryable, job: { id: string; expected_revision: number; guest_id: string }, key: string): Promise<void>;
  sweepDeferredStages(): Promise<void>;
};

function internals(worker: JobRunner) {
  return worker as unknown as Internals;
}

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// Let the actual SQL run, then hold its transaction open so another backend meets the lock.
function holdAfter(db: Db, matches: (sql: string) => boolean) {
  const held = latch<number>();
  const release = latch<void>();
  const transaction = db.transaction.bind(db);
  let paused = false;
  db.transaction = (fn) => transaction((tx) => fn({
    async query<T>(sql: string, args?: unknown[]) {
      const result = await tx.query<T>(sql, args);
      if (!paused && matches(sql)) {
        paused = true;
        const [row] = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        held.resolve(row!.pid);
        await release.promise;
      }
      return result;
    },
  }));
  return {
    held: held.promise,
    release() {
      release.resolve();
      db.transaction = transaction;
    },
  };
}

function beforeEnd<T>(gate: Promise<T>, task: Promise<unknown>, label: string): Promise<T> {
  return Promise.race([
    gate,
    task.then(() => { throw new Error(`${label} finished before reaching the lock gate`); }),
    delay(5000, undefined, { ref: false }).then(() => { throw new Error(`Timed out waiting for ${label}`); }),
  ]);
}

async function waitForBlocked(db: Db, holder: number) {
  await expect.poll(async () => {
    const [row] = await db.query<{ blocked: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
         AND $1::int = ANY(pg_blocking_pids(pid))) AS blocked`, [holder],
    );
    return row!.blocked;
  }, { timeout: 4000, interval: 10 }).toBe(true);
}

describe.skipIf(!serverUrl)("deferred guest video on disposable PostgreSQL", () => {
  it("deduplicates eight enqueues from separate PostgreSQL backends", () => withDatabase(async ({ open, storage }) => {
    const clients: Db[] = [];
    for (let i = 0; i < 8; i++) clients.push(await open());
    const db = clients[0]!;
    await seedSession(db);
    await seedPublication(db, storage, "rec");
    const pids = await Promise.all(clients.map((client) => client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")));
    expect(new Set(pids.map(([row]) => row!.pid)).size).toBe(8);
    // Any backend can insert first. Keep that transaction open while a peer waits on its lock.
    const gates = clients.map((client) => holdAfter(client, (sql) => sql.includes("INSERT INTO deferred_guest_video_work")));
    const pending = clients.map((client) => enqueue(client, storage, "rec"));
    const settled = Promise.allSettled(pending);
    try {
      const holder = await beforeEnd(Promise.race(gates.map((gate) => gate.held)), Promise.race(pending), "enqueue");
      await waitForBlocked(db, holder);
    } finally {
      for (const gate of gates) gate.release();
      await settled;
    }
    const results = await Promise.all(pending);
    expect(results).toEqual(Array.from({ length: 8 }, () => ({ expected_revision: 1, guest_id: guestId, recipe, state: "queued" })));
    const queued = await work(db, "rec");
    expect(queued, `expected one queued deferred video job, found ${queued.length}`).toEqual([{ state: "queued", attempts: 0 }]);
  }), 45000);

  it("keeps originals when enqueue holds the lock before the purge recheck", () => withDatabase(async ({ open, storage }) => {
    const api = await open();
    const workerDb = await open();
    await seedSession(api);
    const { rawKey } = await seedPublication(api, storage, "rec");
    await api.query("INSERT INTO jobs (id, type, recording_id) VALUES ('raw-job', 'purge_raw', 'rec')");
    const worker = runner(workerDb, storage);
    const checking = latch<void>();
    const resume = latch<void>();
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      checking.resolve();
      await resume.promise;
      return head(key);
    });
    const purge = worker.drain();
    const gate = holdAfter(api, (sql) => sql.includes("INSERT INTO deferred_guest_video_work"));
    let request: ReturnType<typeof enqueue> | undefined;
    try {
      await beforeEnd(checking.promise, purge, "purge verification");
      request = enqueue(api, storage, "rec");
      const holder = await beforeEnd(gate.held, request, "enqueue");
      resume.resolve();
      await waitForBlocked(api, holder);
    } finally {
      worker.stop();
      gate.release();
      resume.resolve();
      await Promise.allSettled([request, purge]);
    }
    await expect(request).resolves.toMatchObject({ state: "queued" });
    await purge;
    expect(storage.objects.has(rawKey)).toBe(true);
    expect(await api.query("SELECT raw_deleted_at FROM recordings WHERE id = 'rec'")).toEqual([{ raw_deleted_at: null }]);
    expect(await api.query("SELECT status FROM jobs WHERE id = 'raw-job'")).toEqual([{ status: "queued" }]);
    expect(await work(api, "rec")).toEqual([{ state: "queued", attempts: 0 }]);
  }), 30000);

  it("refuses enqueue after purge marks originals while holding the lock", () => withDatabase(async ({ open, storage }) => {
    const api = await open();
    const workerDb = await open();
    await seedSession(api);
    const { rawKey, combinedKey } = await seedPublication(api, storage, "rec");
    await api.query("INSERT INTO jobs (id, type, recording_id) VALUES ('raw-job', 'purge_raw', 'rec')");
    const gate = holdAfter(workerDb, (sql) => sql.startsWith("UPDATE recordings SET raw_deleted_at"));
    const purge = runner(workerDb, storage).drain();
    let request: ReturnType<typeof enqueue> | undefined;
    try {
      const holder = await beforeEnd(gate.held, purge, "purge marker");
      request = enqueue(api, storage, "rec");
      void request.catch(() => {});
      await waitForBlocked(workerDb, holder);
    } finally {
      gate.release();
      await Promise.allSettled([request, purge]);
    }
    await expect(request).rejects.toMatchObject({ status: 409, code: "originals_removed" });
    await purge;
    expect(await work(api, "rec")).toEqual([]);
    expect(await api.query("SELECT status FROM jobs WHERE id = 'raw-job'")).toEqual([{ status: "done" }]);
    expect(storage.objects.has(rawKey)).toBe(false);
    expect(storage.objects.has(combinedKey)).toBe(true);
  }), 30000);

  it("lets a second runner skip a locked claim and take the next recording", () => withDatabase(async ({ open, storage }) => {
    const db = await open();
    const other = await open();
    await seedSession(db);
    for (const id of ["first", "second"]) {
      await seedPublication(db, storage, id);
      await enqueue(db, storage, id);
    }
    await db.query("UPDATE deferred_guest_video_work SET run_after = now() - interval '1 minute' WHERE recording_id = 'first'");
    const gate = holdAfter(db, (sql) => sql.startsWith("SELECT w.expected_revision"));
    const first = internals(runner(db, storage)).claimDeferredGuestVideo();
    let second: Promise<Claim | null> | undefined;
    try {
      await beforeEnd(gate.held, first, "first claim");
      second = internals(runner(other, storage)).claimDeferredGuestVideo();
      await expect(beforeEnd(second, first, "second claim while first is locked")).resolves.toMatchObject({
        job: { id: "second", attempts: 1 }, source: expect.any(Object),
      });
    } finally {
      gate.release();
      await Promise.allSettled([first, second]);
    }
    await expect(first).resolves.toMatchObject({ job: { id: "first", attempts: 1 }, source: expect.any(Object) });
    for (const id of ["first", "second"]) expect(await work(db, id)).toEqual([{ state: "running", attempts: 1 }]);
  }), 30000);

  it("reclaims an expired lease and fences the old owner by attempt and claim timestamp", () => withDatabase(async ({ open, storage }) => {
    const db = await open();
    const other = await open();
    await seedSession(db);
    await seedPublication(db, storage, "rec");
    await enqueue(db, storage, "rec");
    const oldRunner = runner(db, storage);
    const newRunner = runner(other, storage);
    const old = await internals(oldRunner).claimDeferredGuestVideo();
    expect(old).toMatchObject({ job: { id: "rec", attempts: 1 }, source: expect.any(Object) });
    await db.query("UPDATE deferred_guest_video_work SET locked_until = clock_timestamp() - interval '1 second' WHERE recording_id = 'rec'");
    const replacement = await internals(newRunner).claimDeferredGuestVideo();
    expect(replacement).toMatchObject({ job: { id: "rec", attempts: 2 }, source: expect.any(Object) });
    expect(replacement!.job.claimed_at).not.toBe(old!.job.claimed_at);
    const denied = vi.fn(async () => {});
    expect(await oldRunner.publishDeferredGuestVideo("rec", 1, guestId, denied, 1, old!.job.claimed_at)).toBe(false);
    expect(await oldRunner.publishDeferredGuestVideo("rec", 1, guestId, denied, 2, old!.job.claimed_at)).toBe(false);
    expect(denied).not.toHaveBeenCalled();
    expect(await work(db, "rec")).toEqual([{ state: "running", attempts: 2 }]);
    const publish = vi.fn(async (tx: Queryable) => {
      await tx.query(
        `INSERT INTO outputs (id, recording_id, participant_id, kind, file_name, content_type, storage_key, bytes)
         VALUES ('guest-output', 'rec', $1, 'video', 'Guest - video.mp4', 'video/mp4', 'validated.mp4', 1)`, [guestId],
      );
    });
    expect(await newRunner.publishDeferredGuestVideo("rec", 1, guestId, publish, 2, replacement!.job.claimed_at)).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await work(db, "rec")).toEqual([{ state: "done", attempts: 2 }]);
    expect(await db.query("SELECT id FROM outputs WHERE recording_id = 'rec' AND kind = 'video'")).toEqual([{ id: "guest-output" }]);
  }), 30000);

  it("rechecks the revision after waiting on a concurrent publication", () => withDatabase(async ({ open, storage }) => {
    const db = await open();
    const other = await open();
    await seedSession(db);
    await seedPublication(db, storage, "rec");
    await enqueue(db, storage, "rec");
    const worker = runner(other, storage);
    const claim = await internals(worker).claimDeferredGuestVideo();
    expect(claim).toMatchObject({ job: { id: "rec", attempts: 1 }, source: expect.any(Object) });
    const gate = holdAfter(db, (sql) => sql.startsWith("UPDATE recordings SET revision"));
    const next = db.transaction((tx) => tx.query("UPDATE recordings SET revision = 2 WHERE id = 'rec'"));
    const denied = vi.fn(async () => {});
    let publication: Promise<boolean> | undefined;
    try {
      const holder = await beforeEnd(gate.held, next, "next revision");
      publication = worker.publishDeferredGuestVideo("rec", 1, guestId, denied, 1, claim!.job.claimed_at);
      await waitForBlocked(db, holder);
    } finally {
      gate.release();
      await Promise.allSettled([next, publication]);
    }
    await next;
    await expect(publication).resolves.toBe(false);
    expect(denied).not.toHaveBeenCalled();
    expect(await work(db, "rec")).toEqual([{ state: "stale", attempts: 1 }]);
    expect(await db.query("SELECT id FROM outputs WHERE recording_id = 'rec'")).toEqual([{ id: "mix-rec" }]);
  }), 30000);

  it("fences active guest publication behind recording deletion and cleans its stage", () => withDatabase(async ({ open, storage }) => {
    const api = await open();
    const workerDb = await open();
    await seedSession(api);
    const { rawKey, combinedKey } = await seedPublication(api, storage, "rec");
    await enqueue(api, storage, "rec");
    stageGuestRender();

    const reachedStage = latch<string>();
    const resume = latch<void>();
    const head = storage.head.bind(storage);
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      const object = await head(key);
      reachedStage.resolve(key);
      await resume.promise;
      return object;
    });
    const worker = runner(workerDb, storage);
    const processing = worker.drain();
    const deletion = holdAfter(api, (sql) => sql.startsWith("UPDATE recordings SET deleted_at"));
    let deleting: Promise<void> | undefined;
    let stage: string | undefined;
    try {
      stage = await beforeEnd(reachedStage.promise, processing, "staged upload");
      expect(storage.objects.has(stage)).toBe(true);
      expect(await api.query("SELECT staged_key, state FROM deferred_guest_video_work WHERE recording_id = 'rec'"))
        .toEqual([{ staged_key: stage, state: "running" }]);
      deleting = new ProcessingService(api, storage).deleteRecording(owner, studioId, "rec");
      const holder = await beforeEnd(deletion.held, deleting, "recording deletion");
      resume.resolve();
      await waitForBlocked(api, holder);
    } finally {
      worker.stop(); // Leave physical purge queued so the worker's stage cleanup can be checked separately.
      deletion.release();
      resume.resolve();
      await Promise.allSettled([processing, deleting]);
    }
    await deleting;
    await processing;
    expect(stage).toBeDefined();
    expect(storage.objects.has(stage!)).toBe(false);
    expect(await api.query("SELECT id FROM outputs WHERE recording_id = 'rec'")).toEqual([]);
    expect(await api.query("SELECT staged_key, state FROM deferred_guest_video_work WHERE recording_id = 'rec'"))
      .toEqual([{ staged_key: null, state: "stale" }]);
    expect(await api.query("SELECT deleted_at FROM recordings WHERE id = 'rec'")).toEqual([{ deleted_at: expect.any(Date) }]);
    await expect(new ProcessingService(api, storage).downloadUrl(owner, studioId, "rec", "mix-rec"))
      .rejects.toMatchObject({ status: 404 });
    expect(storage.objects.has(combinedKey)).toBe(true);
    await runner(workerDb, storage).drain();
    expect(storage.objects.has(rawKey)).toBe(false);
    expect(storage.objects.has(combinedKey)).toBe(false);
  }), 30000);

  it("rolls back a failed guest publication and clears the staged object", () => withDatabase(async ({ open, storage }) => {
    const reader = await open();
    const workerDb = await open();
    await seedSession(reader);
    const { combinedKey } = await seedPublication(reader, storage, "rec");
    await enqueue(reader, storage, "rec");
    stageGuestRender();
    let inserted: InsertedGuestOutput | undefined;
    let stageExisted = false;
    let visibleDuringInsert: unknown;
    const failure = failGuestPublication(workerDb, async (output) => {
      inserted = output;
      stageExisted = storage.objects.has(output.storage_key);
      visibleDuringInsert = await reader.query("SELECT id FROM outputs WHERE recording_id = 'rec' ORDER BY id");
    });
    try {
      await runner(workerDb, storage, { maxAttempts: 1 }).drain();
    } finally {
      failure.mockRestore();
    }

    expect(inserted).toMatchObject({ id: expect.any(String), storage_key: expect.any(String), bytes: 20 });
    expect(stageExisted).toBe(true);
    expect(visibleDuringInsert).toEqual([{ id: "mix-rec" }]);
    expect(await reader.query("SELECT id FROM outputs WHERE recording_id = 'rec' ORDER BY id")).toEqual([{ id: "mix-rec" }]);
    expect(await reader.query("SELECT staged_key, state, attempts FROM deferred_guest_video_work WHERE recording_id = 'rec'"))
      .toEqual([{ staged_key: null, state: "failed", attempts: 1 }]);
    expect(storage.objects.has(inserted!.storage_key)).toBe(false);
    expect(storage.objects.has(combinedKey)).toBe(true);
  }), 30000);

  it("retires and sweeps the same staged work under claim contention for 240 iterations", () => withDatabase(async ({ open, storage }) => {
    const retireDb = await open();
    const claimDb = await open();
    const sweepDb = await open();
    const sqlErrors: unknown[] = [];
    const query = sweepDb.query.bind(sweepDb);
    sweepDb.query = async <T,>(sql: string, args?: unknown[]) => {
      try {
        return await query<T>(sql, args);
      } catch (err) {
        sqlErrors.push(err);
        throw err;
      }
    };
    await seedSession(retireDb);
    const { combinedKey } = await seedPublication(retireDb, storage, "rec");
    await enqueue(retireDb, storage, "rec");
    const retire = internals(runner(retireDb, storage));
    const claim = internals(runner(claimDb, storage));
    const sweep = internals(runner(sweepDb, storage));
    const identity = { id: "rec", expected_revision: 1, guest_id: guestId };
    const forcedOverlaps = 24;
    let observedOverlaps = 0;
    for (let i = 0; i < 240; i++) {
      const key = `staged-${i}.mp4`;
      storage.put(key, "abandoned");
      await retireDb.query(
        "UPDATE deferred_guest_video_work SET state = 'failed', locked_until = NULL, staged_key = $1, run_after = now() WHERE recording_id = 'rec'", [key],
      );
      const barrier = i < forcedOverlaps
        ? holdAfter(retireDb, (sql) => sql.startsWith("UPDATE deferred_guest_video_work SET staged_key = NULL"))
        : undefined;
      const retiring = retireDb.transaction((tx) => retire.retireDeferredStage(tx, identity, key));
      let claiming: Promise<Claim | null> | undefined;
      let sweeping: Promise<void> | undefined;
      try {
        if (barrier) await beforeEnd(barrier.held, retiring, "retire holds recording and work locks");
        claiming = claim.claimDeferredGuestVideo();
        sweeping = sweep.sweepDeferredStages();
        if (barrier) {
          const [skipped] = await beforeEnd(Promise.all([claiming, sweeping]), retiring, "claim and sweep overlap retirement");
          expect(skipped).toBeNull();
          // The observer still sees the old pointer. The retirement UPDATE has run but is uncommitted.
          expect(await claimDb.query("SELECT staged_key FROM deferred_guest_video_work WHERE recording_id = 'rec'"))
            .toEqual([{ staged_key: key }]);
          observedOverlaps++;
        }
      } finally {
        barrier?.release();
        const outcomes = await Promise.allSettled([retiring, claiming, sweeping]);
        for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason; // includes SQLSTATE 40P01
      }
      expect(await retireDb.query("SELECT staged_key FROM deferred_guest_video_work WHERE recording_id = 'rec'")).toEqual([{ staged_key: null }]);
      // A late retirement can re-add an already deleted object. Make that absence eligible now.
      await retireDb.query(
        "UPDATE deferred_guest_video_cleanup SET retired_at = now() - interval '25 hours', run_after = now() WHERE storage_key = $1", [key],
      );
      await sweep.sweepDeferredStages();
      expect(storage.objects.has(key)).toBe(false);
      expect(await retireDb.query("SELECT storage_key FROM deferred_guest_video_cleanup")).toEqual([]);
    }
    expect(observedOverlaps).toBe(forcedOverlaps);
    expect(sqlErrors).toEqual([]);
    expect(storage.objects.has(combinedKey)).toBe(true);
  }), 120000);


  it("waits beyond the DDL timeout for another migrator's advisory lock", () => withDatabase(async ({ url, open }) => {
    const holder = new pg.Client({ connectionString: url.href });
    await holder.connect();
    let attempt: Promise<{ state: string; error?: unknown }> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(7472736)");
      attempt = open().then(() => ({ state: "opened" }), (error: unknown) => ({ state: "failed", error }));
      await expect.poll(async () => (await holder.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n,
        { timeout: 2500, interval: 25 }).toBe(1);
      const early = await Promise.race([attempt, delay(3600, { state: "waiting" })]);
      expect(early).toEqual({ state: "waiting" });
      await holder.query("ROLLBACK");
      expect(await attempt).toEqual({ state: "opened" });
    } finally {
      await holder.query("ROLLBACK");
      await attempt;
      await holder.end();
    }
  }), 45000);

  it("bounds migration lock waits and resumes from the last committed version", () => withDatabase(async ({ url, open }) => {
    // Migration 46 needs ACCESS EXCLUSIVE on recordings. A real SELECT in an open
    // transaction holds the conflicting ACCESS SHARE lock until rollback.
    const blocker = new pg.Client({ connectionString: url.href });
    await blocker.connect();
    const before: Queryable = { query: async <T,>(sql: string, params?: unknown[]) => (await blocker.query(sql, params)).rows as T[] };
    let attempt: Promise<unknown> | undefined;
    const watchdog = new AbortController();
    try {
      await applyMigrationPrefix(before, 45);
      const ledgerSql = "SELECT version, applied_at::text FROM schema_migrations ORDER BY version";
      const prefix = await before.query(ledgerSql);
      expect(prefix).toHaveLength(45);
      await before.query("BEGIN");
      await before.query("SELECT id FROM recordings");
      const started = performance.now();
      const migration = open().then(
        () => ({ state: "opened" } as const),
        (error: unknown) => ({ state: "failed", error } as const),
      );
      attempt = migration;
      const waiting = () => before.query<{ pid: number }>(
        "SELECT pid FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
        "AND relation = 'recordings'::regclass AND mode = 'AccessExclusiveLock' AND NOT granted",
      );
      let waiters: Array<{ pid: number }> = [];
      await expect.poll(async () => (waiters = await waiting()), { timeout: 2500, interval: 25 })
        .toEqual([{ pid: expect.any(Number) }]);
      const result = await Promise.race([
        migration,
        delay(5000, { state: "still waiting" } as const, { signal: watchdog.signal }),
      ]);
      console.log("Migration 46 with reader still open:", result.state, Math.round(performance.now() - started), "ms");
      expect(result).toMatchObject({
        state: "failed",
        error: { message: expect.stringMatching(/migration 46.*lock.*health check.*worker/i), cause: { code: "55P03" } },
      });
      await expect.poll(async () => {
        await before.query("SELECT pg_stat_clear_snapshot()");
        return before.query("SELECT pid FROM pg_stat_activity WHERE pid = $1", [waiters[0]!.pid]);
      }, { timeout: 1000, interval: 25 }).toEqual([]);
      expect(await before.query(ledgerSql)).toEqual(prefix);
      expect(await before.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name = 'recordings' AND column_name = 'published_guest_video_recipe'",
      )).toEqual([]);

      await before.query("ROLLBACK");
      const db = await open();
      expect(await db.query("SHOW lock_timeout")).toEqual([{ lock_timeout: "0" }]);
      const ledger = await db.query<{ version: number }>(ledgerSql);
      expect(ledger.slice(0, 45)).toEqual(prefix);
      expect(ledger.map(({ version }) => version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
      expect(await db.query("SELECT published_guest_video_recipe FROM recordings")).toEqual([]);
    } finally {
      watchdog.abort();
      await blocker.query("ROLLBACK");
      await attempt;
      await blocker.end();
    }
  }), 45000);

  it("upgrades populated 14209d59 databases and preserves legacy recordings and downloads", () => withDatabase(async ({ url, open, storage }) => {
    const legacy = MIGRATIONS.slice(0, legacyMigrationCount);
    expect(createHash("sha256").update(JSON.stringify(legacy)).digest("hex")).toBe(legacyMigrationDigest);
    const client = new pg.Client({ connectionString: url.href });
    await client.connect();
    try {
      const before: Queryable = { query: async <T,>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as T[] };
      await applyMigrationPrefix(before, legacyMigrationCount);
      expect(await before.query("SELECT to_regclass('deferred_guest_video_work') AS work")).toEqual([{ work: null }]);
      await seedSession(before);
      await seedPublication(before, storage, "legacy-ready", true);
      await before.query("INSERT INTO recordings (id, session_id, status, started_at, stopped_at) VALUES ('legacy-pending', $1, 'stopped', 3000, 4000)", [sessionId]);
    } finally {
      await client.end();
    }
    const db = await open();
    const service = new ProcessingService(db, storage);
    expect(await db.query("SELECT max(version)::int AS version FROM schema_migrations")).toEqual([{ version: MIGRATIONS.length }]);
    expect(await db.query(
      "SELECT id, revision, published_guest_video_recipe, queued_export_recipe FROM recordings ORDER BY id",
    )).toEqual([
      { id: "legacy-pending", revision: 0, published_guest_video_recipe: null, queued_export_recipe: null },
      { id: "legacy-ready", revision: 1, published_guest_video_recipe: null, queued_export_recipe: null },
    ]);
    expect((await service.getForOwner(owner, "legacy-pending")).processing).toBe("pending");
    const zip = await service.zipContents(owner, studioId, "legacy-ready");
    expect(zip.files.map((file) => file.name)).toEqual(["Combined.mp4", "Guest - video.mp4"]);
    expect(zip.about.body).toContain("Every recording that was made is in them.");
    await expect(enqueue(db, storage, "legacy-ready")).rejects.toMatchObject({ status: 409, code: "revision_recipe_unavailable" });
    await expect(enqueue(db, storage, "legacy-pending")).rejects.toMatchObject({ status: 409, code: "revision_changed" });
    expect(await db.query("SELECT 1 FROM deferred_guest_video_work")).toEqual([]);
  }), 45000);
});
