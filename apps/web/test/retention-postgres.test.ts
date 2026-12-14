import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { chunkStorageKey } from "@tapry/shared";
import { renderRecording } from "@tapry/worker";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { openDb, type Queryable } from "../src/server/db";
import { JobRunner } from "../src/server/jobs";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

// The supplied server must be disposable; each scenario creates its own database.
const serverUrl = process.env.TAPRY_DISPOSABLE_PG_URL;

vi.mock("@tapry/worker", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tapry/worker")>(),
  renderRecording: vi.fn<typeof renderRecording>(),
}));

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 8000);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fixture(opts: { repeatableRead?: boolean } = {}) {
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  const name = `retention_${randomUUID().replaceAll("-", "")}`;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    if (opts.repeatableRead) await admin.query(`ALTER DATABASE "${name}" SET default_transaction_isolation = 'repeatable read'`);
  } finally {
    await admin.end();
  }
  const parsed = new URL(serverUrl!);
  parsed.pathname = `/${name}`;
  const url = parsed.toString();
  const storage = new FakeStorage();
  const t = await setup(storage, { dbUrl: url });
  let other: Awaited<ReturnType<typeof openDb>> | undefined;
  try {
    other = await openDb(url);
    const create = async (text: string, finish: boolean) => {
      const { trackId } = (await expectOk(t.call(`/sessions/${t.sessionId}/tracks`, { recordingId: t.recordingId, kind: "audio", mimeType: "audio/webm;codecs=opus", startedAt: t.now() }))).body;
      const meta = { bytes: text.length, sha256: sha256(text) };
      await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/0/upload-url`, { ...meta, mimeType: "audio/webm;codecs=opus" }));
      storage.put(chunkStorageKey(t.sessionId, trackId, 0), text);
      await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/0/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1 }));
      if (finish) await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 }));
      return trackId as string;
    };
    const first = await create("first", false);
    // A signed URL issued before completion can finish and commit after processing starts.
    await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${first}/chunks/1/upload-url`, { bytes: 4, sha256: sha256("late"), mimeType: "audio/webm;codecs=opus" }));
    await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${first}/complete`, { stoppedAt: t.now(), lastSeq: 0 }));
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
    await t.db.query("DELETE FROM jobs WHERE recording_id = $1", [t.recordingId]);
    const key = `outputs/${t.sessionId}/${t.recordingId}/first.wav`;
    storage.put(key, "processed audio");
    await t.db.query("INSERT INTO outputs (id, recording_id, participant_id, track_id, kind, file_name, content_type, storage_key, bytes) SELECT 'out_a', $1, participant_id, id, 'audio', 'first.wav', 'audio/wav', $2, 15 FROM tracks WHERE id = $3", [t.recordingId, key, first]);
    const combinedKey = `outputs/${t.sessionId}/${t.recordingId}/combined.wav`;
    storage.put(combinedKey, "processed mix");
    await t.db.query("INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes) VALUES ('out_mix', $1, 'combined', 'Combined.wav', 'audio/wav', $2, 13)", [t.recordingId, combinedKey]);
    await t.db.query("UPDATE recordings SET processing = 'ready', revision = 1, published_media_version = media_version, processing_started_at = now(), processed_at = now() WHERE id = $1", [t.recordingId]);
    await t.db.query("INSERT INTO jobs (id, type, recording_id) VALUES ('job_raw', 'purge_raw', $1)", [t.recordingId]);
    return { t, other, storage, create, url, first, key, combinedKey };
  } catch (err) {
    await other?.close();
    await t.db.close();
    throw err;
  }
}

/** The next successful publication schedules fresh retention and eventually purges covered uploads. */
async function rerenderAndPurge(f: Awaited<ReturnType<typeof fixture>>) {
  const { t, other, storage, first } = f;
  let collected = "";
  vi.mocked(renderRecording).mockImplementationOnce(async ([track], opts) => {
    collected = await readFile(track!.rawPath, "utf8");
    await mkdir(opts.workDir, { recursive: true });
    const path = join(opts.workDir, "render.wav");
    await writeFile(path, collected);
    return [
      { kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId },
      { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav", durationMs: 1000 },
    ];
  });
  await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
  await bounded(new JobRunner(other, storage, { ffmpeg: "unused", ffprobe: "unused", rawRetentionMs: 0 }).drain(), "rerender and new purge");
  expect(collected).toBe("firstlate");
  expect(await other.query("SELECT status, error FROM jobs WHERE recording_id = $1 AND type = 'purge_raw' AND id <> 'job_raw'", [t.recordingId])).toEqual([{ status: "done", error: null }]);
  expect(await other.query("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ raw_deleted_at: expect.any(Date) }]);
  expect(await other.query("SELECT seq FROM chunks WHERE track_id = $1", [first])).toEqual([]);
  expect(storage.objects.has(chunkStorageKey(t.sessionId, first, 1))).toBe(false);
}

/** Pause the API's real chunk transaction after INSERT, while it holds the recording lock. */
function holdLateChunk({ t, storage, first }: Awaited<ReturnType<typeof fixture>>) {
  const key = chunkStorageKey(t.sessionId, first, 1);
  storage.put(key, "late");
  let signal!: (pid: number) => void;
  let release!: () => void;
  const inserted = new Promise<number>((resolve) => { signal = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = t.db.transaction.bind(t.db);
  t.db.transaction = async <T,>(fn: (tx: Queryable) => Promise<T>): Promise<T> => original(async (tx) => {
    const result = await fn(tx);
    const [row] = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    signal(row!.pid);
    await gate;
    return result;
  });
  const pending = t.call(`/sessions/${t.sessionId}/tracks/${first}/chunks/1/commit`, {
    bytes: 4, sha256: sha256("late"), startTs: t.now(), endTs: t.now() + 1,
  });
  return {
    pid: () => bounded(Promise.race([inserted, pending.then((res) => { throw new Error(`Commit returned ${res.status} before reaching the gate`); })]), "chunk holds recording lock"),
    async commit() {
      release();
      try {
        await expectOk(bounded(pending, "chunk transaction cleanup"));
      } finally {
        t.db.transaction = original;
      }
    },
  };
}

async function waitForRecordingLock(db: Queryable, holder: number) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const [row] = await db.query<{ blocked: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                       WHERE datname = current_database() AND query LIKE '%recordings%'
                         AND $1::int = ANY(pg_blocking_pids(pid))) AS blocked`,
      [holder],
    );
    if (row!.blocked) return;
    await setImmediate();
  }
  throw new Error("Timed out waiting for a worker blocked by the chunk's recording lock");
}

it.skipIf(!serverUrl)("keeps a chunk that commits while purge waits under a repeatable-read database default", async () => {
  const f = await fixture({ repeatableRead: true });
  const { t, other, storage, first, key } = f;
  try {
    expect(await other.query("SHOW default_transaction_isolation")).toEqual([{ default_transaction_isolation: "repeatable read" }]);
    // Model a late chunk with no processing job to exercise the evidence recheck itself.
    vi.spyOn(t.services.processing, "maybeEnqueue").mockResolvedValueOnce(undefined);
    const head = storage.head.bind(storage);
    let late: ReturnType<typeof holdLateChunk> | undefined;
    let signal!: (chunk: ReturnType<typeof holdLateChunk>) => void;
    const verifying = new Promise<ReturnType<typeof holdLateChunk>>((resolve) => { signal = resolve; });
    vi.spyOn(storage, "head").mockImplementation(async (objectKey) => {
      if (objectKey === key) {
        late = holdLateChunk(f);
        signal(late);
        await late.pid();
      }
      return head(objectKey);
    });
    const runner = new JobRunner(other, storage, { ffmpeg: "unused", ffprobe: "unused", rawRetentionMs: 0 });
    const purge = runner.drain();
    try {
      const chunk = await bounded(verifying, "purge reached export verification");
      await waitForRecordingLock(other, await chunk.pid());
    } finally {
      runner.stop(); // Finish the purge claim and leave the new render queued.
      try {
        await late?.commit();
      } finally {
        await bounded(purge, "purge cleanup");
      }
    }

    expect.soft(await other.query("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ raw_deleted_at: null }]);
    expect.soft(await other.query("SELECT seq FROM chunks WHERE track_id = $1 ORDER BY seq", [first])).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect.soft(storage.objects.has(chunkStorageKey(t.sessionId, first, 1))).toBe(true);
    expect(await other.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "done", error: "kept: not fully processed" }]);
    expect(await other.query("SELECT status FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId])).toEqual([]);
    vi.mocked(storage.head).mockRestore();
    await rerenderAndPurge(f);
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("processing waits for an existing chunk lock and collects the newly committed chunk", async () => {
  const f = await fixture();
  const { t, other, storage } = f;
  try {
    await other.query("DELETE FROM jobs WHERE id = 'job_raw'");
    await other.query("INSERT INTO jobs (id, type, recording_id) VALUES ('job_process', 'process_recording', $1)", [t.recordingId]);
    let collected: string | undefined;
    vi.mocked(renderRecording).mockImplementationOnce(async ([track], opts) => {
      collected = await readFile(track!.rawPath, "utf8");
      await mkdir(opts.workDir, { recursive: true });
      const path = join(opts.workDir, "render.wav");
      await writeFile(path, collected);
      return [
        { kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId },
        { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav", durationMs: 1000 },
      ];
    });
    // R-M3's claim skips locked recording rows. Let it claim while the row
    // is free, then hold the chunk lock when processing tries to set its start time.
    let claimed!: () => void;
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { claimed = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const query = other.query.bind(other);
    other.query = async <T,>(sql: string, params?: unknown[]): Promise<T[]> => {
      if (sql.startsWith("SELECT r.id, r.session_id, r.started_at, r.stopped_at, st.settings")) {
        claimed();
        await gate;
      }
      return query<T>(sql, params);
    };
    let late: ReturnType<typeof holdLateChunk> | undefined;
    const process = new JobRunner(other, storage, { ffmpeg: "unused", ffprobe: "unused" }).drain();
    try {
      await bounded(Promise.race([ready, process.then(() => { throw new Error("Processing ended before claiming the job"); })]), "processing claimed");
      late = holdLateChunk(f);
      const holder = await late.pid();
      resume();
      await waitForRecordingLock(other, holder);
    } finally {
      resume();
      try {
        await late?.commit();
      } finally {
        other.query = query;
        await bounded(process, "processing cleanup");
      }
    }

    expect(collected).toBe("firstlate");
    expect(await other.query("SELECT status FROM jobs WHERE id = 'job_process'")).toEqual([{ status: "done" }]);
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("purges covered originals and keeps both published exports", async () => {
  const { t, other, storage, first, key, combinedKey } = await fixture();
  try {
    const original = chunkStorageKey(t.sessionId, first, 0);
    expect(storage.objects.has(original)).toBe(true);

    await bounded(new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 }).drain(), "purge control");

    expect(await other.query("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ raw_deleted_at: expect.any(Date) }]);
    expect(await other.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "done", error: null }]);
    expect(await other.query("SELECT seq FROM chunks WHERE track_id = $1", [first])).toEqual([]);
    expect(storage.objects.has(original)).toBe(false);
    expect(storage.objects.get(key)?.data.toString()).toBe("processed audio");
    expect(storage.objects.get(combinedKey)?.data.toString()).toBe("processed mix");
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("keeps a late track while completion and its render enqueue commit together", async () => {
  const { t, other, storage, create, first } = await fixture();
  try {
    const late = await create("late", false);
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const enqueue = t.services.processing.maybeEnqueue.bind(t.services.processing);
    vi.spyOn(t.services.processing, "maybeEnqueue").mockImplementationOnce(async (id, tx) => {
      const notify = await enqueue(id, tx);
      reached();
      await gate;
      return notify;
    });
    const complete = t.call(`/sessions/${t.sessionId}/tracks/${late}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
    try {
      await bounded(arrived, "completion and enqueue before commit");
      expect.soft(await other.query("SELECT status FROM tracks WHERE id = $1", [late])).toEqual([{ status: "recording" }]);
      expect.soft(await other.query("SELECT status FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId])).toEqual([]);
      await bounded(new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 }).drain(), "purge");
      const [row] = await other.query<{ raw_deleted_at: Date | null }>("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
      expect(row!.raw_deleted_at).toBeNull();
      expect(storage.objects.has(chunkStorageKey(t.sessionId, late, 0))).toBe(true);
      expect(storage.objects.has(chunkStorageKey(t.sessionId, first, 0))).toBe(true);
      expect(await other.query("SELECT seq FROM chunks WHERE track_id = $1", [late])).toEqual([{ seq: 0 }]);
    } finally {
      release();
      await expectOk(bounded(complete, "completion cleanup"));
    }
    expect(await other.query("SELECT status FROM tracks WHERE id = $1", [late])).toEqual([{ status: "complete" }]);
    expect(await other.query("SELECT status FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId])).toEqual([{ status: "queued" }]);
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl).each([
  ["raw_deleted_at", 409, "originals_removed"],
  ["deleted_at", 410, "recording_deleted"],
] as const)("rejects completion after waiting for %s", async (marker, status, error) => {
  const { t, other, create, url } = await fixture();
  try {
    const arriving = await create("another", false);
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    let pending: ReturnType<typeof t.call> | undefined;
    try {
      await holder.query("BEGIN");
      const holderPid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await holder.query("SELECT id FROM recordings WHERE id = $1 FOR UPDATE", [t.recordingId]);
      let signal!: (pid: number) => void;
      const completionPid = new Promise<number>((resolve) => { signal = resolve; });
      const original = t.db.transaction.bind(t.db);
      t.db.transaction = async <T,>(fn: (tx: Queryable) => Promise<T>): Promise<T> => original(async (tx) => {
        const [row] = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        signal(row!.pid);
        return fn(tx);
      });
      pending = t.call(`/sessions/${t.sessionId}/tracks/${arriving}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
      const pid = await bounded(completionPid, "completion transaction");
      const deadline = Date.now() + 8000;
      let blocked = false;
      for (;;) {
        const [state] = await other.query<{ status: string; blocked: boolean }>(
          `SELECT t.status, $2::int = ANY(pg_blocking_pids($3::int)) AS blocked FROM tracks t WHERE t.id = $1`,
          [arriving, holderPid, pid]);
        if (state!.status !== "recording") break;
        if (state!.blocked) {
          blocked = true;
          break;
        }
        if (Date.now() >= deadline) throw new Error("Timed out waiting for the intended completion transaction");
      }
      await holder.query(`UPDATE recordings SET ${marker} = now() WHERE id = $1`, [t.recordingId]);
      await holder.query("COMMIT");
      expect((await bounded(pending, "completion response"))).toMatchObject({ status, body: { error } });
      const [track] = await other.query<{ status: string }>("SELECT status FROM tracks WHERE id = $1", [arriving]);
      expect(track!.status).toBe("recording");
      expect(blocked, "completion waited on the marker holder before changing the track").toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await holder.end();
      if (pending) await bounded(pending, "completion cleanup");
    }
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("keeps a chunk inserted after collection even when its transaction started earlier", async () => {
  const { t, other, storage, first } = await fixture();
  try {
    const key = chunkStorageKey(t.sessionId, first, 1);
    storage.put(key, "late");
    // Exercise retention's independent guard for older publications with no pending render.
    vi.spyOn(t.services.processing, "maybeEnqueue").mockResolvedValueOnce(undefined);
    type Start = { at: string; transactional: boolean };
    let signal!: (started: Start) => void;
    let release!: () => void;
    const begun = new Promise<Start>((resolve) => { signal = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const originalTransaction = t.db.transaction.bind(t.db);
    t.db.transaction = async <T,>(fn: (tx: Queryable) => Promise<T>): Promise<T> => originalTransaction(async (tx) => {
      // The actual chunk transaction, after BEGIN and before its recording lock.
      const [row] = await tx.query<{ started: string }>("SELECT transaction_timestamp()::text AS started");
      signal({ at: row!.started, transactional: true });
      await gate;
      return fn(tx);
    });
    const originalQuery = t.db.query.bind(t.db);
    t.db.query = async <T,>(sql: string, params?: unknown[]): Promise<T[]> => {
      // Older code issues the real INSERT without a transaction wrapper. Gate that INSERT
      // too, so the red run reaches purge after the same collection/commit ordering.
      if (sql.startsWith("INSERT INTO chunks")) {
        const [row] = await originalQuery<{ started: string }>("SELECT clock_timestamp()::text AS started");
        signal({ at: row!.started, transactional: false });
        await gate;
      }
      return originalQuery<T>(sql, params);
    };
    const pending = t.call(`/sessions/${t.sessionId}/tracks/${first}/chunks/1/commit`, { bytes: 4, sha256: sha256("late"), startTs: t.now(), endTs: t.now() + 1 });
    let start: Start;
    try {
      start = await bounded(begun, "chunk insert or transaction beginning");
      await other.query("UPDATE recordings SET processing_started_at = now() WHERE id = $1", [t.recordingId]);
      const [ordering] = await other.query<{ earlier: boolean }>("SELECT $2::timestamptz < processing_started_at AS earlier FROM recordings WHERE id = $1", [t.recordingId, start.at]);
      expect(ordering!.earlier).toBe(true);
      // The same query as render's collect, before the pending INSERT becomes visible.
      const collected = await other.query<{ seq: number }>("SELECT seq, storage_key, end_ts FROM chunks WHERE track_id = $1 ORDER BY seq", [first]);
      expect(collected.map((c) => c.seq)).toEqual([0]);
      await other.query("UPDATE recordings SET processed_at = clock_timestamp() WHERE id = $1", [t.recordingId]);
    } finally {
      release();
      await bounded(pending, "chunk commit cleanup");
      t.db.transaction = originalTransaction;
      t.db.query = originalQuery;
    }
    expect((await pending).status).toBe(200);
    await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${first}/complete`, { stoppedAt: t.now(), lastSeq: 1 }));
    await bounded(new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 }).drain(), "purge");
    const [row] = await other.query<{ raw_deleted_at: Date | null }>("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
    expect(row!.raw_deleted_at).toBeNull();
    expect(storage.objects.has(key)).toBe(true);
    const [chunk] = await other.query<{ recent: boolean }>("SELECT c.committed_at >= r.processing_started_at AS recent FROM chunks c JOIN tracks t ON t.id = c.track_id JOIN recordings r ON r.id = t.recording_id WHERE c.track_id = $1 AND c.seq = 1", [first]);
    expect(chunk!.recent).toBe(true);
    expect(start.transactional, "the commit began a real transaction before collection").toBe(true);
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("rechecks the evidence after an output HEAD commits a late chunk", async () => {
  const f = await fixture();
  const { t, other, storage, first, key: outputKey } = f;
  try {
    const chunkKey = chunkStorageKey(t.sessionId, first, 1);
    storage.put(chunkKey, "late");
    vi.spyOn(t.services.processing, "maybeEnqueue").mockResolvedValueOnce(undefined);
    const head = storage.head.bind(storage);
    const runner = new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 });
    let called = 0;
    vi.spyOn(storage, "head").mockImplementation(async (key) => {
      const result = await head(key);
      if (key === outputKey) {
        called++;
        await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${first}/chunks/1/commit`, { bytes: 4, sha256: sha256("late"), startTs: t.now(), endTs: t.now() + 1 }));
        runner.stop();
      }
      return result;
    });
    await bounded(runner.drain(), "purge with HEAD hook");
    const [row] = await other.query<{ raw_deleted_at: Date | null }>("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
    const [job] = await other.query<{ status: string }>("SELECT status FROM jobs WHERE id = 'job_raw'");
    expect(called).toBe(1);
    expect(row!.raw_deleted_at).toBeNull();
    expect(job!.status).toBe("done");
    expect(await other.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "done", error: "kept: not fully processed" }]);
    expect(await other.query("SELECT status FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId])).toEqual([]);
    expect(storage.objects.has(chunkKey)).toBe(true);
    expect(storage.objects.has(chunkStorageKey(t.sessionId, first, 0))).toBe(true);
    expect(await other.query("SELECT seq FROM chunks WHERE track_id = $1 ORDER BY seq", [first])).toEqual([{ seq: 0 }, { seq: 1 }]);
    vi.mocked(storage.head).mockRestore();
    await rerenderAndPurge(f);
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl).each([
  ["raw_deleted_at", 409, "originals_removed"],
  ["deleted_at", 410, "recording_deleted"],
] as const)("rejects a chunk commit after waiting for %s", async (marker, status, error) => {
  const { t, other, storage, first, url } = await fixture();
  const holder = new pg.Client({ connectionString: url });
  let pending: ReturnType<typeof t.call> | undefined;
  try {
    const chunkKey = chunkStorageKey(t.sessionId, first, 1);
    storage.put(chunkKey, "late");
    await holder.connect();
    await holder.query("BEGIN");
    const holderPid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    await holder.query("SELECT id FROM recordings WHERE id = $1 FOR UPDATE", [t.recordingId]);
    let signal!: (pid: number) => void;
    const begun = new Promise<number>((resolve) => { signal = resolve; });
    const original = t.db.transaction.bind(t.db);
    t.db.transaction = async <T,>(fn: (tx: Queryable) => Promise<T>): Promise<T> => original(async (tx) => {
      const [row] = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      signal(row!.pid);
      return fn(tx);
    });
    pending = t.call(`/sessions/${t.sessionId}/tracks/${first}/chunks/1/commit`, { bytes: 4, sha256: sha256("late"), startTs: t.now(), endTs: t.now() + 1 });
    // The baseline may respond without starting a transaction. Assert its actual response
    // and database effects instead of treating an absent transaction as a timeout.
    const started = await bounded(Promise.race([begun, pending.then(() => null)]), "chunk transaction or response");
    let blocked = false;
    if (started !== null) {
      const deadline = Date.now() + 8000;
      for (;;) {
        const [state] = await other.query<{ blocked: boolean; inserted: boolean }>("SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked, EXISTS(SELECT 1 FROM chunks WHERE track_id = $3 AND seq = 1) AS inserted", [holderPid, started, first]);
        if (state!.blocked) {
          blocked = true;
          break;
        }
        if (state!.inserted) break;
        if (Date.now() >= deadline) throw new Error("Timed out waiting for the intended chunk transaction");
      }
    }
    await holder.query(`UPDATE recordings SET ${marker} = now() WHERE id = $1`, [t.recordingId]);
    await holder.query("COMMIT");
    expect((await bounded(pending, "chunk response"))).toMatchObject({ status, body: { error } });
    const rows = await other.query("SELECT 1 FROM chunks WHERE track_id = $1 AND seq = 1", [first]);
    expect(rows).toHaveLength(0);
    expect(blocked, "chunk commit waited on the marker holder before inserting").toBe(true);
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    await holder.end();
    if (pending) await bounded(pending, "chunk cleanup");
    await other.close();
    await t.db.close();
  }
}, 30000);
