import { chunkStorageKey } from "@tapry/shared";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CancelledError, renderRecording, throwIfCancelled } from "@tapry/worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
import * as workerInfo from "../src/server/worker-info";
import { RoutedStorage, StorageTargets } from "../src/server/own-storage";
import type { Storage } from "../src/server/storage";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

const MIME = "audio/webm;codecs=opus";

async function duringHead<T>(operation: Promise<T>, onBlocked: () => T): Promise<T> {
  const timer = new AbortController();
  try {
    // The old runner held the PGlite transaction. Release this test's wait so it can fail cleanly.
    return await Promise.race([operation, delay(1000, undefined, { signal: timer.signal }).then(onBlocked)]);
  } finally {
    timer.abort();
  }
}

vi.mock("@tapry/worker", async (importOriginal) => {
  const worker = await importOriginal<typeof import("@tapry/worker")>();
  return { ...worker, renderRecording: vi.fn<typeof renderRecording>(), throwIfCancelled: vi.fn(worker.throwIfCancelled) };
});

// RAW_RETENTION_DAYS: the original uploads of a processed recording are removed after a while,
// the processed files stay. Off by default; these tests drive the purge_raw job directly.
describe("raw upload retention", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let storage: FakeStorage;

  beforeEach(async () => {
    vi.mocked(renderRecording).mockReset();
    storage = new FakeStorage();
    t = await setup(storage);
  });
  afterEach(() => t?.db.close());

  const runner = (target: Storage = storage, lockMs?: number) => new JobRunner(t.db, target, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0, lockMs });
  const rec = async () =>
    (await t.db.query<{ processing: string; raw_deleted_at: Date | null }>("SELECT processing, raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]))[0]!;
  const keysUnder = (prefix: string) => [...storage.objects.keys()].filter((k) => k.startsWith(prefix));
  const stop = () => expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));

  async function uploadTrack(parts: string[], complete = true) {
    const { trackId } = (
      await expectOk(t.call(`/sessions/${t.sessionId}/tracks`, { recordingId: t.recordingId, kind: "audio", mimeType: MIME, startedAt: t.now() }))
    ).body;
    for (const [seq, text] of parts.entries()) {
      const meta = { bytes: Buffer.byteLength(text), sha256: sha256(text) };
      await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/upload-url`, { ...meta, mimeType: MIME }));
      storage.put(chunkStorageKey(t.sessionId, trackId, seq), text);
      await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1 }));
    }
    if (complete) await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: parts.length - 1 }));
    return trackId as string;
  }

  /** Historical database and storage state, with the actual purge_raw job due. */
  async function processed(combined: "present" | "missing row" | "missing object" | "truncated object" = "present", schedule = true) {
    await stop();
    await t.db.query("DELETE FROM jobs WHERE recording_id = $1", [t.recordingId]); // skip real processing
    const key = `outputs/${t.sessionId}/${t.recordingId}/out_a.wav`;
    storage.put(key, "processed audio");
    await t.db.query(
      `INSERT INTO outputs (id, recording_id, participant_id, track_id, kind, file_name, content_type, storage_key, bytes) SELECT 'out_a', $1, participant_id, id, 'audio', 'Guest - audio.wav', 'audio/wav', $2, 15 FROM tracks WHERE recording_id = $1 AND kind = 'audio' ORDER BY created_at, id LIMIT 1`,
      [t.recordingId, key],
    );
    if (combined !== "missing row") {
      const mix = `outputs/${t.sessionId}/${t.recordingId}/out_mix.wav`;
      const data = "processed mix";
      if (combined !== "missing object") storage.put(mix, combined === "truncated object" ? data.slice(1) : data);
      await t.db.query(
        `INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes)
         VALUES ('out_mix', $1, 'combined', 'Combined.wav', 'audio/wav', $2, $3)`,
        [t.recordingId, mix, data.length],
      );
    }
    await t.db.query("UPDATE recordings SET processing = 'ready', revision = 1, published_media_version = media_version, processed_at = clock_timestamp(), processing_started_at = clock_timestamp() WHERE id = $1", [t.recordingId]);
    if (schedule) await t.db.query("INSERT INTO jobs (id, type, recording_id) VALUES ('job_raw', 'purge_raw', $1)", [t.recordingId]);
    return key;
  }

  it.each([false, true])("rejects an incomplete render result before publication (previous revision: %s)", async (previous) => {
    const trackId = await uploadTrack(["original chunk"]);
    if (previous) {
      await processed("present", false);
      await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
    } else {
      await stop();
    }
    const outputs = () => t.db.query("SELECT id, kind, storage_key FROM outputs WHERE recording_id = $1 ORDER BY id", [t.recordingId]);
    const originalOutputs = await outputs();
    const originalObjects = [...storage.objects.entries()];

    // Inject the incomplete result returned by the old pipeline after a combined failure.
    // No successful render is simulated. The real runner will decide whether to publish this.
    vi.mocked(renderRecording).mockImplementationOnce(async ([track], opts) => {
      const path = join(opts.workDir, "track.wav");
      await mkdir(opts.workDir, { recursive: true });
      await writeFile(path, "incomplete candidate's per-person artifact");
      opts.onSkipped?.({ kind: "combined", reason: "test: combined encoder failed" });
      return [{ kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId }];
    });

    await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", rawRetentionMs: 0, maxAttempts: 1 }).drain();

    expect(renderRecording).toHaveBeenCalledTimes(1);
    expect.soft(await rec()).toEqual({ processing: "failed", raw_deleted_at: null });
    expect.soft(await t.db.query("SELECT revision FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ revision: previous ? 1 : 0 }]);
    expect.soft(await outputs()).toEqual(originalOutputs);
    expect.soft([...storage.objects.entries()]).toEqual(originalObjects);
    expect.soft(await t.db.query("SELECT seq FROM chunks WHERE track_id = $1", [trackId])).toEqual([{ seq: 0 }]);
    expect(await t.db.query("SELECT type, status FROM jobs WHERE recording_id = $1", [t.recordingId])).toEqual([
      { type: "process_recording", status: "failed" },
    ]);
  });

  it("preserves committed output objects when publication returns an ambiguous error", async () => {
    await uploadTrack(["original"]);
    await processed("present", false);
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
    vi.mocked(renderRecording).mockImplementation(async ([track], opts) => {
      const path = join(opts.workDir, "render.wav");
      await mkdir(opts.workDir, { recursive: true });
      await writeFile(path, "new rendered data");
      return [
        { kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId },
        { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav", durationMs: 1000 },
      ];
    });
    const transaction = t.db.transaction.bind(t.db);
    const query = t.db.query.bind(t.db);
    let publishing = false, ambiguous = false;
    const spy = vi.spyOn(t.db, "transaction").mockImplementation((fn) => transaction(async (tx) => {
      const txQuery = tx.query.bind(tx);
      tx.query = ((sql: string, ...args: unknown[]) => {
        if (sql.includes("DELETE FROM outputs WHERE recording_id")) publishing = true;
        return txQuery(sql, ...args as [unknown[]]);
      }) as typeof tx.query;
      return fn(tx);
    }).then((value) => { if (publishing && !ambiguous) { ambiguous = true; throw new Error("commit reply lost"); } return value; }));
    const querySpy = vi.spyOn(t.db, "query").mockImplementation(((sql: string, ...args: unknown[]) => {
      if (ambiguous && sql.includes("SELECT 1 FROM outputs WHERE recording_id")) return Promise.resolve([]);
      return query(sql, ...args as [unknown[]]);
    }) as typeof t.db.query);
    await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", maxAttempts: 1 }).drain();
    spy.mockRestore(); querySpy.mockRestore();
    expect(ambiguous).toBe(true);
    const outputs = await t.db.query<{ storage_key: string; kind: string }>("SELECT storage_key, kind FROM outputs WHERE recording_id = $1 ORDER BY kind", [t.recordingId]);
    expect(outputs.map((o) => o.kind)).toEqual(["audio", "combined"]);
    expect(outputs.every((o) => storage.objects.get(o.storage_key)?.data.toString() === "new rendered data")).toBe(true);
  });

  it("cleans candidate objects when the final publication cancellation check throws", async () => {
    await uploadTrack(["original"]); await processed("present", false);
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
    vi.mocked(renderRecording).mockImplementation(async ([track], opts) => {
      const path = join(opts.workDir, "render.wav"); await mkdir(opts.workDir, { recursive: true }); await writeFile(path, "candidate");
      return [
        { kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId },
        { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav", durationMs: 1000 },
      ];
    });
    const before = [...storage.objects.keys()].sort();
    const transaction = t.db.transaction.bind(t.db);
    let final = false, cancelled = false;
    const spy = vi.spyOn(t.db, "transaction").mockImplementation((fn) => transaction(async (tx) => {
      const query = tx.query.bind(tx);
      tx.query = ((sql: string, ...args: unknown[]) => {
        if (sql.includes("UPDATE recordings SET transcript = 'off'")) final = true;
        return query(sql, ...args as [unknown[]]);
      }) as typeof tx.query;
      return fn(tx);
    }));
    vi.mocked(throwIfCancelled).mockImplementation(() => { if (final) { cancelled = true; throw new CancelledError(); } });
    try { await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", maxAttempts: 1 }).drain(); }
    finally { spy.mockRestore(); vi.mocked(throwIfCancelled).mockImplementation((await vi.importActual<typeof import("@tapry/worker")>("@tapry/worker")).throwIfCancelled); }
    expect(cancelled).toBe(true);
    expect([...storage.objects.keys()].sort()).toEqual(before);
  });

  it("retries a rolled-back ambiguous publication without deleting its saved objects", async () => {
    await uploadTrack(["original"]);
    await processed("present", false);
    const prior = await t.db.query("SELECT id FROM outputs WHERE recording_id = $1 ORDER BY id", [t.recordingId]);
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
    vi.mocked(renderRecording).mockImplementation(async ([track], opts) => {
      const path = join(opts.workDir, "render.wav");
      await mkdir(opts.workDir, { recursive: true }); await writeFile(path, "candidate");
      return [
        { kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId },
        { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav", durationMs: 1000 },
      ];
    });
    const transaction = t.db.transaction.bind(t.db);
    let publishing = false, injected = false;
    const spy = vi.spyOn(t.db, "transaction").mockImplementation((fn) => transaction(async (tx) => {
      const query = tx.query.bind(tx);
      tx.query = ((sql: string, ...args: unknown[]) => {
        if (sql.includes("DELETE FROM outputs WHERE recording_id")) publishing = true;
        return query(sql, ...args as [unknown[]]);
      }) as typeof tx.query;
      const value = await fn(tx);
      if (publishing && !injected) { injected = true; throw new Error("commit failed"); }
      return value;
    }));
    const oldKeys = new Set(storage.objects.keys());
    await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", maxAttempts: 2 }).drain();
    spy.mockRestore();
    expect(injected).toBe(true);
    expect(await t.db.query("SELECT id FROM outputs WHERE recording_id = $1 ORDER BY id", [t.recordingId])).toEqual(prior);
    expect(await t.db.query("SELECT status FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId])).toEqual([{ status: "queued" }]);
    expect([...storage.objects.keys()].filter((key) => !oldKeys.has(key))).toHaveLength(2);
  });

  it("keeps the previous revision and removes unpublished files after publication fails, then retries without duplicates", async () => {
    await uploadTrack(["original"]);
    await processed("present", false);
    const outputs = () => t.db.query<{ storage_key: string; kind: string }>("SELECT storage_key, kind FROM outputs WHERE recording_id = $1 ORDER BY kind", [t.recordingId]);
    const prior = await outputs();
    const priorKeys = [...storage.objects.keys()].sort();
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
    vi.mocked(renderRecording).mockImplementation(async ([track], opts) => {
      const path = join(opts.workDir, "render.wav");
      await mkdir(opts.workDir, { recursive: true });
      await writeFile(path, "new rendered data");
      return [
        { kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId },
        { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav", durationMs: 1000 },
      ];
    });
    const transaction = t.db.transaction.bind(t.db);
    let injected = false;
    const spy = vi.spyOn(t.db, "transaction").mockImplementation((fn) => transaction(async (tx) => {
      const query = tx.query.bind(tx);
      tx.query = ((sql: string, ...args: unknown[]) => {
        if (!injected && sql.includes("DELETE FROM outputs WHERE recording_id")) {
          injected = true;
          throw new Error("injected publication failure");
        }
        return query(sql, ...args as [unknown[]]);
      }) as typeof tx.query;
      return fn(tx);
    }));
    await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", maxAttempts: 1 }).drain();
    spy.mockRestore();
    expect(injected).toBe(true);
    expect(await outputs()).toEqual(prior);
    expect([...storage.objects.keys()].sort()).toEqual(priorKeys);
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
    await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", maxAttempts: 1 }).drain();
    const current = await outputs();
    expect(current.map((o) => o.kind)).toEqual(["audio", "combined"]);
    expect(current.every((o) => storage.objects.get(o.storage_key)?.data.toString() === "new rendered data")).toBe(true);
    expect([...storage.objects.keys()].filter((key) => key.startsWith(`outputs/${t.sessionId}/${t.recordingId}/`)).sort())
      .toEqual(current.map((o) => o.storage_key).sort());
  });

  it("removes the original uploads and keeps the processed files", async () => {
    const trackId = await uploadTrack(["abc", "defg"]);
    const output = await processed();
    await runner().drain();

    expect(keysUnder(`recordings/${t.sessionId}/${trackId}/`)).toEqual([]);
    expect(storage.objects.has(output)).toBe(true);
    expect((await rec()).raw_deleted_at).not.toBeNull();
    const [recording] = (await expectOk(t.hostBrowser.get(`/studios/${t.studio.id}/recordings`))).body.recordings;
    expect(recording).toMatchObject({ rawDeleted: true, bytes: 28, processing: "ready" });
  });

  it.each(["reclaimed", "start changed", "attempt changed"] as const)("does not publish when the processing claim is %s", async (change) => {
    const trackId = await uploadTrack(["first"], false);
    await stop();
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));

    let collected!: (data: string) => void;
    let resume!: () => void;
    const firstRender = new Promise<string>((resolve) => { collected = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const renders: string[] = [];
    vi.mocked(renderRecording).mockImplementation(async ([track], opts) => {
      const data = await readFile(track!.rawPath, "utf8");
      renders.push(data);
      if (renders.length === 1) {
        collected(data);
        await gate;
      }
      await mkdir(opts.workDir, { recursive: true });
      const path = join(opts.workDir, "render.wav");
      await writeFile(path, data);
      return [
        { kind: "audio", path, fileName: "Guest - audio.wav", contentType: "audio/wav", durationMs: 1000, trackId: track!.trackId, participantId: track!.participantId },
        { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav", durationMs: 1000 },
      ];
    });

    const outputs = () => t.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE recording_id = $1 ORDER BY id", [t.recordingId]);
    const job = () => t.db.query("SELECT status, attempts FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId]);
    const publication = () => t.db.query("SELECT revision, processing, raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
    const stale = new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", rawRetentionMs: 86_400_000 }).drain();
    let previous: Awaited<ReturnType<typeof outputs>>;
    let state: Awaited<ReturnType<typeof publication>>;
    let claim: Awaited<ReturnType<typeof job>>;
    try {
      expect(await Promise.race([firstRender, stale.then(() => "runner ended before rendering")])).toBe("first");
      if (change === "reclaimed") {
        storage.put(chunkStorageKey(t.sessionId, trackId, 1), "second");
        await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/1/commit`, { bytes: 6, sha256: sha256("second"), startTs: t.now(), endTs: t.now() + 1 }));
        await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 1 }));
        await t.db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId]);
        await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" }).drain();
        expect(renders).toEqual(["first", "firstsecond"]);
        expect(await job()).toEqual([{ status: "done", attempts: 2 }]);
        expect(await publication()).toEqual([{ revision: 1, processing: "ready", raw_deleted_at: null }]);
      } else if (change === "start changed") {
        await t.db.query("UPDATE recordings SET processing_started_at = processing_started_at + interval '1 microsecond' WHERE id = $1", [t.recordingId]);
      } else {
        await t.db.query("UPDATE jobs SET attempts = attempts + 1 WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId]);
      }
      previous = await outputs();
      state = await publication();
      claim = await job();
    } finally {
      resume();
      await stale;
    }

    expect.soft(await outputs()).toEqual(previous);
    expect.soft(previous.map((o) => storage.objects.get(o.storage_key)?.data.toString())).toEqual(previous.map(() => "firstsecond"));
    expect.soft(await publication()).toEqual(state);
    expect.soft(await job()).toEqual(claim);
    expect(await t.db.query("SELECT id FROM jobs WHERE recording_id = $1 AND type = 'purge_raw'", [t.recordingId])).toEqual([]);
  });

  it("does not let a stale cancelled attempt change the new claim or its progress", { timeout: 15000 }, async () => {
    await uploadTrack(["original"]);
    await stop();
    let arrived!: () => void;
    const downloading = new Promise<void>((resolve) => { arrived = resolve; });
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    vi.spyOn(storage, "downloadTo").mockImplementationOnce(async () => {
      arrived();
      await blocked;
      throw new Error("download failed after cancellation");
    });
    const run = new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" }).drain();
    await Promise.race([downloading, run.then(() => { throw new Error("worker stopped before download"); })]);
    await t.db.query("UPDATE jobs SET attempts = attempts + 1, cancel_requested = true WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId]);
    await t.db.query("UPDATE recordings SET progress = $2, processing = 'processing' WHERE id = $1", [t.recordingId, JSON.stringify({ stage: "new attempt" })]);
    await delay(4000);
    resume();
    await run;
    expect(await t.db.query("SELECT status, attempts FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId])).toEqual([{ status: "running", attempts: 2 }]);
    expect(await t.db.query("SELECT processing, progress FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ processing: "processing", progress: { stage: "new attempt" } }]);
  });

  it("does not start processing after originals are removed", async () => {
    await uploadTrack(["original"]);
    await stop();
    const worker = new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" });
    const internal = worker as unknown as { claim(): Promise<any>; startProcessing(id: string, job: any): Promise<unknown> };
    const job = await internal.claim();
    expect(job).toBeTruthy();
    await t.db.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [t.recordingId]);
    expect(await internal.startProcessing(t.recordingId, job)).toBeNull();
    expect((await rec()).processing).toBe("failed");
    expect(await t.db.query("SELECT status, locked_until, error FROM jobs WHERE id = $1", [job.id])).toEqual([{ status: "failed", locked_until: null, error: "originals removed" }]);
  });

  it("keeps an existing revision ready when processing finds removed originals", async () => {
    await uploadTrack(["original"]);
    await stop();
    await t.db.query("UPDATE recordings SET revision = 1 WHERE id = $1", [t.recordingId]);
    const worker = new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" });
    const internal = worker as unknown as { claim(): Promise<any>; startProcessing(id: string, job: any): Promise<unknown> };
    const job = await internal.claim();
    expect(job).toBeTruthy();
    await t.db.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [t.recordingId]);
    expect(await internal.startProcessing(t.recordingId, job)).toBeNull();
    expect((await rec()).processing).toBe("ready");
    expect(await t.db.query("SELECT status, error FROM jobs WHERE id = $1", [job.id])).toEqual([{ status: "failed", error: "originals removed" }]);
  });

  it("keeps originals when a late rerender is refused for scratch space", async () => {
    const trackId = await uploadTrack(["first"], false);
    const late = "late";
    const meta = { bytes: late.length, sha256: sha256(late), mimeType: MIME };
    const chunkPath = `/sessions/${t.sessionId}/tracks/${trackId}/chunks/1`;
    // Presign while the track is open; its PUT may finish after completion.
    await expectOk(t.call(`${chunkPath}/upload-url`, meta));
    expect((await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 1 }))).body.missingSeqs).toEqual([1]);
    await processed("present", false);
    const key = chunkStorageKey(t.sessionId, trackId, 1);
    storage.put(key, late);
    await expectOk(t.call(`${chunkPath}/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1 }));
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(1);
    try { await runner().drain(); } finally { space.mockRestore(); }
    expect((await rec()).processing).toBe("ready");
    await t.db.query("INSERT INTO jobs (id, type, recording_id) VALUES ('job_raw_after_refusal', 'purge_raw', $1)", [t.recordingId]);
    await runner().drain();
    expect((await rec()).raw_deleted_at).toBeNull();
    expect(storage.objects.get(key)?.data.toString()).toBe(late);
  });

  it("retires a queued raw purge when a rerender is refused", async () => {
    const trackId = await uploadTrack(["first"], false);
    const late = "late";
    const meta = { bytes: late.length, sha256: sha256(late), mimeType: MIME };
    const chunkPath = `/sessions/${t.sessionId}/tracks/${trackId}/chunks/1`;
    // Presign while the track is open; its PUT may finish after completion.
    await expectOk(t.call(`${chunkPath}/upload-url`, meta));
    expect((await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 1 }))).body.missingSeqs).toEqual([1]);
    await processed("present", false);
    await t.db.query("INSERT INTO jobs (id, type, recording_id, run_after) VALUES ('job_raw_pending', 'purge_raw', $1, now() + interval '1 day')", [t.recordingId]);
    storage.put(chunkStorageKey(t.sessionId, trackId, 1), late);
    await expectOk(t.call(`${chunkPath}/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1 }));
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(1);
    try { await runner().drain(); } finally { space.mockRestore(); }
    expect((await rec()).processing).toBe("ready");
    expect(await t.db.query("SELECT status, error FROM jobs WHERE id = 'job_raw_pending'")).toEqual([{ status: "done", error: "kept: re-render refused" }]);
    expect(storage.objects.has(chunkStorageKey(t.sessionId, trackId, 1))).toBe(true);
  });

  it("keeps originals when newer media is not in a ready revision", async () => {
    const trackId = await uploadTrack(["first"]);
    await processed();
    await t.db.query("UPDATE recordings SET media_version = published_media_version + 1, processing_error = NULL, processing_started_at = clock_timestamp() + interval '1 second' WHERE id = $1", [t.recordingId]);
    await runner().drain();
    expect((await rec()).raw_deleted_at).toBeNull();
    expect(storage.objects.has(chunkStorageKey(t.sessionId, trackId, 0))).toBe(true);
    expect(await t.db.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "done", error: "kept: not fully processed" }]);
  });

  it("resumes an interrupted deletion after the originals marker was committed", async () => {
    const trackId = await uploadTrack(["abc", "def"]);
    const output = await processed();
    const original = chunkStorageKey(t.sessionId, trackId, 0);
    const remaining = chunkStorageKey(t.sessionId, trackId, 1);
    vi.spyOn(storage, "deletePrefix").mockImplementationOnce(async () => {
      await storage.delete([original]);
      throw new Error("storage disconnected after deleting the first object");
    });
    await runner().drain();
    expect((await rec()).raw_deleted_at).not.toBeNull();
    expect(storage.objects.has(original)).toBe(false);
    expect(storage.objects.has(remaining)).toBe(true);
    expect(await t.db.query("SELECT status FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "queued" }]);

    await t.db.query("UPDATE jobs SET run_after = now() WHERE id = 'job_raw'");
    await runner().drain();
    expect.soft(storage.objects.has(remaining)).toBe(false);
    expect.soft(await t.db.query("SELECT seq FROM chunks WHERE track_id = $1", [trackId])).toEqual([]);
    expect(storage.objects.has(output)).toBe(true);
    expect(await t.db.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "done", error: null }]);
  });

  it("keeps ownership when the worker renews during export verification", async () => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    const readLease = async () => (await t.db.query<{ lease: string }>(
      "SELECT locked_until::text AS lease FROM jobs WHERE id = 'job_raw'",
    ))[0]!.lease;
    const head = storage.head.bind(storage);
    let before: string | undefined;
    let after: string | undefined;
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      before = await readLease();
      vi.advanceTimersByTime(1000);
      after = await readLease();
      return head(key);
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await runner(storage, 3000).drain();
    } finally {
      vi.useRealTimers();
    }

    expect(before).toEqual(expect.any(String));
    expect(after).toEqual(expect.any(String));
    expect(after).not.toBe(before);
    expect(await t.db.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "done", error: null }]);
    expect((await rec()).raw_deleted_at).not.toBeNull();
    expect(storage.objects.has(chunkStorageKey(t.sessionId, trackId, 0))).toBe(false);
  });

  it("resolves an uncached storage route through PGlite while verifying exports", async () => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    const targets = new StorageTargets(t.db, "test-only-key");
    const lookup = targets.forSession.bind(targets);
    vi.spyOn(targets, "forSession").mockImplementation((id) => duringHead(lookup(id), () => {
      throw new Error("PGlite storage route lookup blocked behind the purge transaction");
    }));

    await runner(new RoutedStorage(storage, targets)).drain();

    expect(targets.forSession).toHaveBeenCalledWith(t.sessionId);
    expect((await rec()).raw_deleted_at).not.toBeNull();
    expect(storage.objects.has(chunkStorageKey(t.sessionId, trackId, 0))).toBe(false);
  });

  it("cancels stalled storage checks and retries without deleting originals", async () => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    const cancelled: string[] = [];
    vi.spyOn(storage, "head").mockImplementation((key, signal?: AbortSignal) => {
      if (!signal) throw new Error("storage verification had no abort signal");
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
        cancelled.push(key);
        reject(signal.reason);
      }, { once: true }));
    });

    await runner(new RoutedStorage(storage, new StorageTargets(t.db, null)), 2000).drain();

    expect.soft(cancelled.map((key) => key.split("/").at(-1)).sort()).toEqual(["out_a.wav", "out_mix.wav"]);
    expect.soft(await rec()).toEqual({ processing: "ready", raw_deleted_at: null });
    expect.soft(await t.db.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([
      { status: "queued", error: expect.stringMatching(/timeout/i) },
    ]);
    expect(storage.objects.has(chunkStorageKey(t.sessionId, trackId, 0))).toBe(true);
  });

  it.each([
    ["revision", "UPDATE recordings SET revision = revision + 1 WHERE id = $1"],
    ["publication time", "UPDATE recordings SET processed_at = processed_at + interval '1 microsecond' WHERE id = $1"],
    ["output identity", "UPDATE outputs SET id = 'out_replaced' WHERE recording_id = $1 AND kind = 'combined'"],
    ["eligibility", "UPDATE recordings SET processing = 'queued' WHERE id = $1"],
    ["raw deletion marker", "UPDATE recordings SET raw_deleted_at = TIMESTAMPTZ '2000-01-01' WHERE id = $1"],
    ["job claim", "UPDATE jobs SET attempts = attempts + 1, status = 'done', error = 'other owner' WHERE id = 'job_raw' AND recording_id = $1"],
    ["job lease", "UPDATE jobs SET locked_until = locked_until + interval '1 second' WHERE id = 'job_raw' AND recording_id = $1"],
  ])("keeps originals when %s changes during storage verification", async (change, sql) => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    const head = storage.head.bind(storage);
    let update: Promise<unknown> | undefined;
    let blocked = false;
    vi.spyOn(storage, "head").mockImplementationOnce(async (key) => {
      update = t.db.query(sql, [t.recordingId]);
      await duringHead(update, () => { blocked = true; });
      return head(key);
    });

    await runner().drain();
    await update;

    expect.soft(blocked).toBe(false);
    expect.soft((await rec()).raw_deleted_at).toEqual(change === "raw deletion marker" ? new Date("2000-01-01Z") : null);
    expect.soft(storage.objects.has(chunkStorageKey(t.sessionId, trackId, 0))).toBe(true);
    expect.soft(await t.db.query("SELECT seq FROM chunks WHERE track_id = $1", [trackId])).toEqual([{ seq: 0 }]);
    if (change === "job claim") {
      expect(await t.db.query("SELECT status, error FROM jobs WHERE id = 'job_raw'")).toEqual([{ status: "done", error: "other owner" }]);
    }
  });

  it.each(["missing row", "missing object", "truncated object"] as const)(
    "keeps originals for a historical ready revision with a %s for the combined export",
    async (combined) => {
      const trackId = await uploadTrack(["abc"]);
      const key = chunkStorageKey(t.sessionId, trackId, 0);
      const original = storage.objects.get(key);
      const output = await processed(combined);

      await runner().drain();

      expect.soft(await rec()).toEqual({ processing: "ready", raw_deleted_at: null });
      expect.soft(storage.objects.get(key)).toEqual(original);
      expect.soft(await t.db.query("SELECT seq FROM chunks WHERE track_id = $1", [trackId])).toEqual([{ seq: 0 }]);
      expect(storage.objects.has(output)).toBe(true);
    },
  );

  it("refuses reprocessing and late uploads after originals are removed, and still reports host deletion", async () => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    await runner().drain();

    const again = await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("originals_removed");
    const path = `/sessions/${t.sessionId}/tracks`;
    const meta = { bytes: 3, sha256: sha256("abc") };
    const calls = () => Promise.all([
      t.call(path, { recordingId: t.recordingId, kind: "video", mimeType: MIME, startedAt: t.now() }),
      t.call(`${path}/${trackId}/chunks/0/upload-url`, { ...meta, mimeType: MIME }),
      t.call(`${path}/${trackId}/chunks/0/commit`, { ...meta, startTs: 0, endTs: 1 }),
      t.call(`${path}/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 }),
    ]);
    for (const res of await calls()) {
      expect.soft(res).toMatchObject({ status: 409, body: { error: "originals_removed" } });
    }
    await expectOk(t.hostBrowser.del(`/studios/${t.studio.id}/recordings/${t.recordingId}`));
    for (const res of await calls()) {
      expect(res).toMatchObject({ status: 410, body: { error: "recording_deleted" } });
    }
  });

  it("keeps everything while a guest's track is still arriving", async () => {
    const trackId = await uploadTrack(["abc"], false);
    await processed();
    await runner().drain();

    expect(keysUnder(`recordings/${t.sessionId}/${trackId}/`)).toHaveLength(1);
    expect((await rec()).raw_deleted_at).toBeNull();
  });

  it("keeps a late track when enqueue fails and rolls back its completion", async () => {
    await uploadTrack(["first"]);
    await processed();
    const late = await uploadTrack(["late"], false);
    vi.spyOn(t.services.processing, "maybeEnqueue").mockRejectedValueOnce(new Error("enqueue unavailable"));
    expect((await t.call(`/sessions/${t.sessionId}/tracks/${late}/complete`, { stoppedAt: t.now(), lastSeq: 0 })).status).toBe(500);
    expect(await t.db.query("SELECT status FROM tracks WHERE id = $1", [late])).toEqual([{ status: "recording" }]);
    await runner().drain();
    expect((await rec()).raw_deleted_at).toBeNull();
    expect(keysUnder(`recordings/${t.sessionId}/${late}/`)).toHaveLength(1);
  });

  it("keeps originals when a verified output is missing", async () => {
    const trackId = await uploadTrack(["abc"]);
    const output = await processed();
    storage.objects.delete(output);
    await runner().drain();
    expect((await rec()).raw_deleted_at).toBeNull();
    expect(keysUnder(`recordings/${t.sessionId}/${trackId}/`)).toHaveLength(1);
  });

  it("keeps originals when chunks arrived after processing began", async () => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    await t.db.query("UPDATE recordings SET processing_started_at = (SELECT min(c.committed_at) FROM chunks c JOIN tracks t ON t.id = c.track_id WHERE t.recording_id = $1) WHERE id = $1", [t.recordingId]);
    await runner().drain();
    expect((await rec()).raw_deleted_at).toBeNull();
    expect(keysUnder(`recordings/${t.sessionId}/${trackId}/`)).toHaveLength(1);
  });

  it("waits while the recording is being processed again", async () => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    await t.db.query("UPDATE recordings SET processing = 'queued' WHERE id = $1", [t.recordingId]);
    await runner().drain();

    expect(keysUnder(`recordings/${t.sessionId}/${trackId}/`)).toHaveLength(1);
    const [job] = await t.db.query<{ status: string }>("SELECT status FROM jobs WHERE id = 'job_raw'");
    expect(job!.status).toBe("queued"); // comes back later
  });

  it("keeps the originals when a track couldn't be read: they are that person's only copy", async () => {
    const trackId = await uploadTrack(["a"]);
    await processed();
    await t.db.query(`UPDATE recordings SET skipped_tracks = '[{"name":"Sam","kind":"audio"}]' WHERE id = $1`, [t.recordingId]);
    await runner().drain();
    expect((await rec()).raw_deleted_at).toBeNull();
    expect(keysUnder(`recordings/${t.sessionId}/${trackId}/`)).toHaveLength(1);
  });
});
