import { randomUUID } from "node:crypto";
import { chunkStorageKey } from "@tapry/shared";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { openDb, type Queryable } from "../src/server/db";
import { JobRunner } from "../src/server/jobs";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

// The supplied server must be disposable; each scenario creates its own database.
const serverUrl = process.env.TAPRY_DISPOSABLE_PG_URL;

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

async function fixture() {
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  const name = `retention_${randomUUID().replaceAll("-", "")}`;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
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
    const first = await create("first", true);
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
    await t.db.query("DELETE FROM jobs WHERE recording_id = $1", [t.recordingId]);
    const key = `outputs/${t.sessionId}/${t.recordingId}/first.wav`;
    storage.put(key, "processed audio");
    await t.db.query("INSERT INTO outputs (id, recording_id, track_id, kind, file_name, content_type, storage_key, bytes) VALUES ('out_a', $1, $3, 'audio', 'first.wav', 'audio/wav', $2, 15)", [t.recordingId, key, first]);
    await t.db.query("UPDATE recordings SET processing = 'ready', processing_started_at = now() + interval '1 second' WHERE id = $1", [t.recordingId]);
    await t.db.query("INSERT INTO jobs (id, type, recording_id) VALUES ('job_raw', 'purge_raw', $1)", [t.recordingId]);
    return { t, other, storage, create, url, first, key };
  } catch (err) {
    await other?.close();
    await t.db.close();
    throw err;
  }
}

it.skipIf(!serverUrl)("keeps a late completion when purge runs before its enqueue", async () => {
  const { t, other, storage, create } = await fixture();
  try {
    const late = await create("late", false);
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(t.services.processing, "maybeEnqueue").mockImplementationOnce(async () => { reached(); await gate; });
    const complete = t.call(`/sessions/${t.sessionId}/tracks/${late}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
    try {
      await bounded(arrived, "completion before enqueue");
      await bounded(new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 }).drain(), "purge");
      const [row] = await other.query<{ raw_deleted_at: Date | null }>("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
      expect(row!.raw_deleted_at).toBeNull();
      expect(storage.objects.has(chunkStorageKey(t.sessionId, late, 0))).toBe(true);
    } finally {
      release();
      await bounded(complete, "completion cleanup");
    }
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("rejects completion after the recording lock marks originals removed", async () => {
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
      for (;;) {
        const [state] = await other.query<{ status: string; blocked: boolean }>(
          `SELECT t.status, $2::int = ANY(pg_blocking_pids($3::int)) AS blocked FROM tracks t WHERE t.id = $1`,
          [arriving, holderPid, pid]);
        if (state!.blocked || state!.status !== "recording") break;
        if (Date.now() >= deadline) throw new Error("Timed out waiting for the intended completion transaction");
      }
      await holder.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [t.recordingId]);
      await holder.query("COMMIT");
      expect((await bounded(pending, "completion response")).status).toBe(410);
      const [track] = await other.query<{ status: string }>("SELECT status FROM tracks WHERE id = $1", [arriving]);
      expect(track!.status).toBe("recording");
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
    let signal!: (started: string) => void;
    let release!: () => void;
    const begun = new Promise<string>((resolve) => { signal = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = t.db.transaction.bind(t.db);
    t.db.transaction = async <T,>(fn: (tx: Queryable) => Promise<T>): Promise<T> => original(async (tx) => {
      // This is the actual chunk transaction, after BEGIN and before its recording lock.
      const [row] = await tx.query<{ started: string }>("SELECT transaction_timestamp()::text AS started");
      signal(row!.started);
      await gate;
      return fn(tx);
    });
    const pending = t.call(`/sessions/${t.sessionId}/tracks/${first}/chunks/1/commit`, { bytes: 4, sha256: sha256("late"), startTs: t.now(), endTs: t.now() + 1 });
    try {
      const began = await bounded(begun, "chunk transaction beginning");
      await other.query("UPDATE recordings SET processing_started_at = now() WHERE id = $1", [t.recordingId]);
      const [ordering] = await other.query<{ earlier: boolean }>("SELECT $2::timestamptz < processing_started_at AS earlier FROM recordings WHERE id = $1", [t.recordingId, began]);
      expect(ordering!.earlier).toBe(true);
      // The same query as render's collect, before the pending INSERT becomes visible.
      const collected = await other.query<{ seq: number }>("SELECT seq, storage_key, end_ts FROM chunks WHERE track_id = $1 ORDER BY seq", [first]);
      expect(collected.map((c) => c.seq)).toEqual([0]);
    } finally {
      release();
      await bounded(pending, "chunk commit cleanup");
      t.db.transaction = original;
    }
    expect((await pending).status).toBe(200);
    vi.spyOn(t.services.processing, "maybeEnqueue").mockRejectedValueOnce(new Error("enqueue unavailable"));
    await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${first}/complete`, { stoppedAt: t.now(), lastSeq: 1 }));
    await bounded(new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 }).drain(), "purge");
    const [row] = await other.query<{ raw_deleted_at: Date | null }>("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
    expect(row!.raw_deleted_at).toBeNull();
    expect(storage.objects.has(key)).toBe(true);
    const [chunk] = await other.query<{ recent: boolean }>("SELECT c.committed_at >= r.processing_started_at AS recent FROM chunks c JOIN tracks t ON t.id = c.track_id JOIN recordings r ON r.id = t.recording_id WHERE c.track_id = $1 AND c.seq = 1", [first]);
    expect(chunk!.recent).toBe(true);
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("rechecks the evidence after an output HEAD commits a late chunk", async () => {
  const { t, other, storage, first, key: outputKey } = await fixture();
  try {
    await other.query("UPDATE recordings SET processing_started_at = clock_timestamp() WHERE id = $1", [t.recordingId]);
    const chunkKey = chunkStorageKey(t.sessionId, first, 1);
    storage.put(chunkKey, "late");
    const head = storage.head.bind(storage);
    let called = 0;
    vi.spyOn(storage, "head").mockImplementation(async (key) => {
      const result = await head(key);
      if (key === outputKey) {
        called++;
        await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${first}/chunks/1/commit`, { bytes: 4, sha256: sha256("late"), startTs: t.now(), endTs: t.now() + 1 }));
      }
      return result;
    });
    await bounded(new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 }).drain(), "purge with HEAD hook");
    const [row] = await other.query<{ raw_deleted_at: Date | null }>("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
    const [job] = await other.query<{ status: string }>("SELECT status FROM jobs WHERE id = 'job_raw'");
    expect(called).toBe(1);
    expect(row!.raw_deleted_at).toBeNull();
    expect(job!.status).toBe("queued");
    expect(storage.objects.has(chunkKey)).toBe(true);
  } finally {
    await other.close();
    await t.db.close();
  }
}, 30000);

it.skipIf(!serverUrl)("rejects a chunk commit that waits behind the deletion marker", async () => {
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
    const pid = await bounded(begun, "chunk transaction");
    const deadline = Date.now() + 8000;
    for (;;) {
      const [state] = await other.query<{ blocked: boolean; inserted: boolean }>("SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked, EXISTS(SELECT 1 FROM chunks WHERE track_id = $3 AND seq = 1) AS inserted", [holderPid, pid, first]);
      if (state!.blocked) break;
      if (state!.inserted) throw new Error("chunk inserted without waiting for the marker lock");
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the intended chunk transaction");
    }
    await holder.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [t.recordingId]);
    await holder.query("COMMIT");
    expect((await bounded(pending, "chunk response")).status).toBe(410);
    const rows = await other.query("SELECT 1 FROM chunks WHERE track_id = $1 AND seq = 1", [first]);
    expect(rows).toHaveLength(0);
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    await holder.end();
    if (pending) await bounded(pending, "chunk cleanup");
    await other.close();
    await t.db.close();
  }
}, 30000);
