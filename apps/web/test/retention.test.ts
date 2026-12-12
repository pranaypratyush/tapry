import { chunkStorageKey } from "@tapry/shared";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderRecording } from "@tapry/worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

const MIME = "audio/webm;codecs=opus";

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

  const runner = () => new JobRunner(t.db, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 });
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
      `INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes) VALUES ('out_a', $1, 'audio', 'Guest - audio.wav', 'audio/wav', $2, 15)`,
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
    await t.db.query("UPDATE recordings SET processing = 'ready', revision = 1, processed_at = now() WHERE id = $1", [t.recordingId]);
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
