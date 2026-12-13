import { chunkStorageKey } from "@tapry/shared";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { renderRecording } from "@tapry/worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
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

vi.mock("@tapry/worker", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tapry/worker")>(),
  renderRecording: vi.fn<typeof renderRecording>(),
}));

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
    await t.db.query("UPDATE recordings SET processing = 'ready', revision = 1, processed_at = clock_timestamp(), processing_started_at = clock_timestamp() WHERE id = $1", [t.recordingId]);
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

  it("then refuses to process again, and turns away a late upload (410) instead of half-using it", async () => {
    const trackId = await uploadTrack(["abc"]);
    await processed();
    await runner().drain();

    const again = await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("originals_removed");
    const late = await t.call(`/sessions/${t.sessionId}/tracks`, { recordingId: t.recordingId, kind: "video", mimeType: MIME, startedAt: t.now() });
    expect(late.status).toBe(410);
    const commit = await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/0/commit`, { bytes: 3, sha256: sha256("abc"), startTs: 0, endTs: 1 });
    expect(commit.status).toBe(410);
  });

  it("keeps everything while a guest's track is still arriving", async () => {
    const trackId = await uploadTrack(["abc"], false);
    await processed();
    await runner().drain();

    expect(keysUnder(`recordings/${t.sessionId}/${trackId}/`)).toHaveLength(1);
    expect((await rec()).raw_deleted_at).toBeNull();
  });

  it("keeps a late completed track when enqueue fails", async () => {
    await uploadTrack(["first"]);
    await processed();
    const late = await uploadTrack(["late"], false);
    vi.spyOn(t.services.processing, "maybeEnqueue").mockRejectedValueOnce(new Error("enqueue unavailable"));
    await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${late}/complete`, { stoppedAt: t.now(), lastSeq: 0 }));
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
