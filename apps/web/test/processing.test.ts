import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkStorageKey } from "@tapry/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate, type Db, type Queryable } from "../src/server/db";
import { JobRunner } from "../src/server/jobs";
import * as workerInfo from "../src/server/worker-info";
import { MIGRATIONS } from "../src/server/migrations";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const hasFfmpeg = (() => {
  try {
    execFileSync(ffmpeg, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const MIME = "audio/webm;codecs=opus";

describe("recording processing", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let storage: FakeStorage;

  beforeEach(async () => {
    storage = new FakeStorage();
    t = await setup(storage);
  });

  const host = () => t.client({ token: t.host.token });
  const stop = () => host().post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`);
  const processing = async () =>
    (await t.db.query<{ processing: string }>("SELECT processing FROM recordings WHERE id = $1", [t.recordingId]))[0]!
      .processing;
  const jobs = () => t.db.query<{ status: string }>("SELECT status FROM jobs WHERE recording_id = $1", [t.recordingId]);

  /** Register a track for the guest and upload `parts` as its chunks, the way the recorder does. */
  async function uploadTrack(parts: Buffer[], opts: { complete?: boolean; token?: string; kind?: "audio" | "video" } = {}) {
    const token = opts.token ?? t.guest.token;
    const mimeType = opts.kind === "video" ? "video/webm;codecs=vp8" : MIME;
    const { trackId } = (
      await t.call(
        `/sessions/${t.sessionId}/tracks`,
        { recordingId: t.recordingId, kind: opts.kind ?? "audio", mimeType, startedAt: t.now() },
        token,
      )
    ).body;
    for (const [seq, data] of parts.entries()) {
      const meta = { bytes: data.length, sha256: sha256(data) };
      await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/upload-url`, { ...meta, mimeType }, token);
      storage.put(chunkStorageKey(t.sessionId, trackId, seq), data);
      await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1 }, token);
    }
    if (opts.complete !== false) {
      await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: parts.length - 1 }, token);
    }
    return trackId as string;
  }

  it("fails before downloading media when scratch space is insufficient", async () => {
    await uploadTrack([Buffer.from("media")]);
    await stop();
    const download = vi.spyOn(storage, "downloadTo");
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(1);
    try {
      await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", maxAttempts: 1 }).drain();
      expect(download).not.toHaveBeenCalled();
      const [job] = await t.db.query<{ status: string; error: string }>("SELECT status, error FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId]);
      expect(job?.status).toBe("failed");
      expect(job?.error).toMatch(/insufficient scratch space/i);
    } finally {
      space.mockRestore();
      download.mockRestore();
    }
  });

  async function largeVideoInputs() {
    const first = await uploadTrack([Buffer.from("a")], { kind: "video" });
    const second = await uploadTrack([Buffer.from("b")], { kind: "video" });
    await t.db.query("UPDATE chunks SET bytes = 3600000000 WHERE track_id = ANY($1::text[])", [[first, second]]);
    t.tick(3_600_000);
    await stop();
  }

  it("accepts two one-hour cameras when 50 GB scratch is available", async () => {
    await largeVideoInputs();
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(50_000_000_000);
    const download = vi.spyOn(storage, "downloadTo").mockRejectedValueOnce(new Error("download reached"));
    try {
      await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused", maxAttempts: 1 }).drain();
      expect(download).toHaveBeenCalled();
    } finally { space.mockRestore(); download.mockRestore(); }
  });

  // The 5x estimate deliberately changes this 7.2 GB input from accepted to refused at 40 GB.
  it("refuses two one-hour cameras when 40 GB is below the estimate", async () => {
    await largeVideoInputs();
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(40_000_000_000);
    const download = vi.spyOn(storage, "downloadTo");
    try {
      await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" }).drain();
      expect(download).not.toHaveBeenCalled();
      expect(await jobs()).toEqual([{ status: "failed" }]);
    } finally { space.mockRestore(); download.mockRestore(); }
  });

  it("fails insufficient scratch on the first attempt with a host-visible size and path", async () => {
    await largeVideoInputs();
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(10_000_000_000);
    const download = vi.spyOn(storage, "downloadTo");
    try {
      await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" }).drain();
      expect(download).not.toHaveBeenCalled();
      const [job] = await t.db.query<{ status: string; attempts: number }>("SELECT status, attempts FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId]);
      expect(job).toEqual({ status: "failed", attempts: 1 });
      const [recording] = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body.recordings;
      expect(recording.processing).toBe("failed");
      expect(recording.processingError).toMatch(/(?:need|needed).*GiB.*(?:free|available).*GiB/i);
      expect(recording.processingError).toContain(tmpdir());
      expect(recording.processingError).toContain("Original recordings are kept. Free space on the server, then use Process again.");
    } finally { space.mockRestore(); download.mockRestore(); }
  });

  it("reserves at least 25 percent above the sampled peak for the four-camera take total input size", async () => {
    const trackId = await uploadTrack([Buffer.from("media")], { kind: "video" });
    await t.db.query("UPDATE chunks SET bytes = 1326777468 WHERE track_id = $1", [trackId]);
    t.tick(1_800_000);
    await stop();
    // Free space of reserve plus 1.25x the sampled peak must still be refused.
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(5 * 1024 ** 3 + Math.ceil(4_845_746_327 * 1.25));
    const download = vi.spyOn(storage, "downloadTo").mockRejectedValueOnce(new Error("unexpected download"));
    try {
      await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" }).drain();
      expect(download).not.toHaveBeenCalled();
      const [job] = await t.db.query<{ status: string; attempts: number }>("SELECT status, attempts FROM jobs WHERE recording_id = $1 AND type = 'process_recording'", [t.recordingId]);
      expect(job).toEqual({ status: "failed", attempts: 1 });
    } finally { space.mockRestore(); download.mockRestore(); }
  });

  it("keeps a published revision downloadable when a late upload is refused for scratch space", async () => {
    const trackId = await uploadTrack([Buffer.from("first")], { complete: false });
    const late = Buffer.from("late");
    const meta = { bytes: late.length, sha256: sha256(late) };
    const chunkPath = `/sessions/${t.sessionId}/tracks/${trackId}/chunks/1`;
    // A PUT URL obtained while recording can be committed after the track completes.
    expect((await t.call(`${chunkPath}/upload-url`, { ...meta, mimeType: MIME })).status).toBe(200);
    expect(await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 1 })).toMatchObject({ status: 200, body: { missingSeqs: [1] } });
    t.tick(2000);
    await stop();
    await t.db.query("UPDATE jobs SET status = 'done', finished_at = now() WHERE recording_id = $1", [t.recordingId]);
    await t.db.query("UPDATE recordings SET processing = 'ready', revision = 1, processed_at = now(), published_media_version = media_version WHERE id = $1", [t.recordingId]);
    const key = `outputs/${t.sessionId}/${t.recordingId}/combined.wav`;
    storage.put(key, "published audio", "audio/wav");
    await t.db.query("INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes) VALUES ('out_old', $1, 'combined', 'Combined.wav', 'audio/wav', $2, 15)", [t.recordingId, key]);
    storage.put(chunkStorageKey(t.sessionId, trackId, 1), late);
    expect((await t.call(`${chunkPath}/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1 })).status).toBe(200);
    expect(await processing()).toBe("queued");
    const space = vi.spyOn(workerInfo, "freeBytes").mockResolvedValue(1);
    try { await new JobRunner(t.db, storage, { ffmpeg: "unused", ffprobe: "unused" }).drain(); }
    finally { space.mockRestore(); }
    const [recording] = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body.recordings;
    expect(recording).toMatchObject({ processing: "ready", revision: 1, processingError: expect.stringContaining("Insufficient scratch space") });
    expect(recording.outputs).toEqual(expect.arrayContaining([expect.objectContaining({ id: "out_old" })]));
    const cookie = [...t.hostBrowser.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const zip = await t.fetchFor()(`https://app.test/api/studios/${t.studio.id}/recordings/${t.recordingId}/zip`, { headers: { host: "app.test", cookie } });
    expect(zip.status).toBe(200);
    expect((await zip.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(storage.objects.get(key)?.data.toString()).toBe("published audio");
  });

  describe("when processing is queued", () => {
    it("waits for the last upload after Stop", async () => {
      const trackId = await uploadTrack([Buffer.from("a")], { complete: false });
      await stop();
      expect(await processing()).toBe("pending");
      expect(await jobs()).toEqual([]);

      await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
      expect(await processing()).toBe("queued");
      expect(await jobs()).toEqual([{ status: "queued" }]);
    });

    it("queues on Stop when every track is already uploaded", async () => {
      await uploadTrack([Buffer.from("a")]);
      expect(await processing()).toBe("pending"); // still recording
      await stop();
      expect(await processing()).toBe("queued");
    });

    it("queues when the host ends the session", async () => {
      await uploadTrack([Buffer.from("a")]);
      await host().post(`/sessions/${t.sessionId}/end`);
      expect(await processing()).toBe("queued");
    });

    it("rolls back track completion if the render cannot be queued, so the client can retry", async () => {
      const trackId = await uploadTrack([Buffer.from("a")], { complete: false });
      await stop();
      const path = `/sessions/${t.sessionId}/tracks/${trackId}/complete`;
      const body = { stoppedAt: t.now(), lastSeq: 0 };

      await t.db.query("ALTER TABLE jobs ADD CONSTRAINT test_reject_process_job CHECK (type <> 'process_recording')");
      try {
        expect.soft((await t.call(path, body)).status).toBe(500);
        const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
        expect.soft(recordings[0]).toMatchObject({ processing: "pending", incompleteTracks: 1, uploadedAt: null });
        expect.soft(await jobs()).toEqual([]);
      } finally {
        await t.db.query("ALTER TABLE jobs DROP CONSTRAINT test_reject_process_job");
      }

      expect((await t.call(path, body)).status).toBe(200);
      expect(await processing()).toBe("queued");
      expect(await jobs()).toEqual([{ status: "queued" }]);
    });

    it("upgrades legacy pending and rendered recordings without losing track of late media", async () => {
      const trackId = await uploadTrack([Buffer.from("a")]);
      const mediaVersionMigration = MIGRATIONS.findIndex((sql) => sql.startsWith("ALTER TABLE recordings ADD COLUMN media_version ")) + 1;
      expect(mediaVersionMigration).toBeGreaterThan(0);
      await t.db.transaction(async (tx) => {
        // Recreate the preceding media-version schema on this disposable database, then seed legacy rows.
        await tx.query("ALTER TABLE recordings DROP COLUMN media_version, DROP COLUMN scheduled_media_version, DROP COLUMN published_media_version");
        await tx.query("DELETE FROM schema_migrations WHERE version = $1", [mediaVersionMigration]);
        await tx.query(
          `INSERT INTO recordings (id, session_id, status, processing, started_at, stopped_at, number, revision, processing_started_at, processed_at)
           SELECT legacy.id, session_id, 'stopped', 'ready', started_at, started_at + 1000, number + extra, 1,
                  now() - interval '1 minute', now() - interval '30 seconds'
           FROM recordings CROSS JOIN (VALUES ('rec_legacy_ready', 1), ('rec_legacy_late', 2)) AS legacy(id, extra)
           WHERE recordings.id = $1`,
          [t.recordingId],
        );
        await tx.query(
          `INSERT INTO tracks (id, session_id, recording_id, participant_id, kind, mime_type, started_at)
           SELECT 'trk_legacy_late', session_id, 'rec_legacy_late', participant_id, kind, mime_type, started_at
           FROM tracks WHERE id = $1`,
          [trackId],
        );
        await tx.query(
          `INSERT INTO chunks (track_id, seq, start_ts, end_ts, bytes, sha256, storage_key, committed_at)
           SELECT 'trk_legacy_late', seq, start_ts, end_ts, bytes, sha256, storage_key, now() FROM chunks WHERE track_id = $1`,
          [trackId],
        );
      });

      await migrate(t.db);

      expect.soft(await t.db.query("SELECT id, media_version, scheduled_media_version, published_media_version FROM recordings ORDER BY id")).toEqual(expect.arrayContaining([
        { id: t.recordingId, media_version: 0, scheduled_media_version: null, published_media_version: 0 },
        { id: "rec_legacy_ready", media_version: 0, scheduled_media_version: 0, published_media_version: 0 },
        { id: "rec_legacy_late", media_version: 1, scheduled_media_version: 0, published_media_version: 0 },
      ]));
      expect((await stop()).status).toBe(200);
      expect(await jobs()).toEqual([{ status: "queued" }]);
      const completed = await t.call(`/sessions/${t.sessionId}/tracks/trk_legacy_late/complete`, { stoppedAt: t.now(), lastSeq: 0 });
      expect(completed.status).toBe(200);
      expect(await t.db.query("SELECT status FROM jobs WHERE recording_id = 'rec_legacy_late' AND type = 'process_recording'")).toEqual([{ status: "queued" }]);
    });

    it("never queues twice for the same recording", async () => {
      await uploadTrack([Buffer.from("a")]);
      await stop();
      await stop();
      await t.services.processing.enqueue(t.recordingId);
      expect(await jobs()).toHaveLength(1);
    });
  });

  describe("host controls", () => {
    it("processes without a guest who never finished uploading", async () => {
      await uploadTrack([Buffer.from("a")], { complete: false });
      await stop();
      const res = await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`);
      expect(res.status).toBe(202);
      expect(await processing()).toBe("queued");
    });

    it("refuses to process a recording that is still running", async () => {
      const res = await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`);
      expect(res).toMatchObject({ status: 409, body: { error: "still_recording" } });
    });

    it("keeps other hosts out", async () => {
      await stop();
      const stranger = t.client();
      expect((await stranger.get(`/studios/${t.studio.id}/recordings`)).status).toBe(401);
      expect((await stranger.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(401);
    });

    it("lists recordings with their state", async () => {
      await uploadTrack([Buffer.from("a")], { complete: false });
      await stop();
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings).toEqual([
        expect.objectContaining({ id: t.recordingId, status: "stopped", processing: "pending", tracks: 1, incompleteTracks: 1, outputs: [] }),
      ]);
    });
  });

  describe("job runner lifecycle (separate workers)", () => {
    /** A stand-in for ffmpeg that just takes its time, so a job stays running. */
    function slowFfmpeg(seconds: number) {
      const path = join(mkdtempSync(join(tmpdir(), "tapry-slow-")), "ffmpeg");
      writeFileSync(path, `#!/bin/sh\nsleep ${seconds}\nexit 1\n`);
      chmodSync(path, 0o755);
      return path;
    }
    const lockedUntil = async () =>
      new Date(
        (await t.db.query<{ locked_until: string }>("SELECT locked_until FROM jobs WHERE recording_id = $1", [t.recordingId]))[0]!
          .locked_until,
      ).getTime();
    const waitFor = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 50));
    };

    it("keeps renewing the lock while a job runs, so no other worker takes it", async () => {
      await uploadTrack([Buffer.from("a")]);
      await stop();
      const slow = slowFfmpeg(3);
      const runner = new JobRunner(t.db, storage, { ffmpeg: slow, ffprobe: slow, lockMs: 1500, maxAttempts: 1 });
      const running = runner.drain();
      await waitFor(async () => (await jobs())[0]?.status === "running");
      const first = await lockedUntil();
      await new Promise((r) => setTimeout(r, 1200));
      expect(await lockedUntil()).toBeGreaterThan(first); // renewed while still working

      // A second worker polling now finds nothing to claim.
      const other = new JobRunner(t.db, storage, { ffmpeg: slow, ffprobe: slow, lockMs: 1500 });
      const claimed = await (other as unknown as { claim(): Promise<unknown> }).claim();
      expect(claimed).toBeNull();
      await running;
    });

    it("stops a running job when the host asks: the work is killed, nothing retries, and it can be processed again", async () => {
      await uploadTrack([Buffer.from("a")]);
      await stop();
      // Would run for a minute: a recording of hours takes hours (found on the live server, 16 Nov 2026).
      const path = join(mkdtempSync(join(tmpdir(), "tapry-slow-")), "ffmpeg");
      writeFileSync(path, "#!/bin/sh\nexec sleep 60\n");
      chmodSync(path, 0o755);
      const runner = new JobRunner(t.db, storage, { ffmpeg: path, ffprobe: path });
      const running = runner.drain();
      await waitFor(async () => (await jobs())[0]?.status === "running");

      const began = Date.now();
      const res = await t.hostBrowser.del(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`);
      expect(res).toMatchObject({ status: 202, body: { stopping: true } });
      await running;
      expect(Date.now() - began).toBeLessThan(15_000); // within a few seconds, not the minute it had left

      expect(await t.db.query("SELECT status, error FROM jobs WHERE recording_id = $1", [t.recordingId])).toEqual([{ status: "failed", error: "cancelled" }]);
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0]).toMatchObject({ processing: "failed", processingError: expect.stringContaining("You stopped this") });
      // The uploads are untouched: the same recording can be queued again.
      expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
      expect(await processing()).toBe("queued");
    }, 30_000);

    it("stops a job that is still waiting, and says so when there is nothing to stop", async () => {
      await uploadTrack([Buffer.from("a")]);
      await stop();
      expect(await processing()).toBe("queued");
      const stranger = t.client();
      expect((await stranger.del(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(401);

      expect((await t.hostBrowser.del(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
      expect(await processing()).toBe("failed");
      expect(await t.db.query("SELECT status, error FROM jobs WHERE recording_id = $1", [t.recordingId])).toEqual([{ status: "failed", error: "cancelled" }]);
      // No worker finds anything to do.
      const runner = new JobRunner(t.db, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
      expect(await (runner as unknown as { claim(): Promise<unknown> }).claim()).toBeNull();

      expect(await t.hostBrowser.del(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).toMatchObject({ status: 409, body: { error: "not_processing" } });
    });

    it("hands a running job back to the queue on shutdown, without counting it as a failure", async () => {
      await uploadTrack([Buffer.from("a")]);
      await stop();
      const slow = slowFfmpeg(5);
      const runner = new JobRunner(t.db, storage, { ffmpeg: slow, ffprobe: slow });
      void runner.drain();
      await waitFor(async () => (await jobs())[0]?.status === "running");

      const released = await runner.shutdown();
      expect(released).toMatch(/^job_/);
      const [job] = await t.db.query<{ status: string; attempts: number; locked_until: unknown }>(
        "SELECT status, attempts, locked_until FROM jobs WHERE recording_id = $1",
        [t.recordingId],
      );
      expect(job).toEqual({ status: "queued", attempts: 0, locked_until: null });
      expect(await processing()).toBe("queued");

      // Another worker can claim it straight away.
      const next = new JobRunner(t.db, storage, { ffmpeg: slow, ffprobe: slow });
      expect(await (next as unknown as { claim(): Promise<{ id: string } | null> }).claim()).toMatchObject({ id: released });
    });

    it("has nothing to hand back when idle", async () => {
      const runner = new JobRunner(t.db, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
      expect(await runner.shutdown()).toBeNull();
    });
  });

  describe.skipIf(!hasFfmpeg)("job runner with ffmpeg", () => {
    let media: Buffer;
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tapry-proc-test-"));
      const file = join(dir, "a.webm");
      execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-af", "volume=4", "-c:a", "libopus", file]);
      media = readFileSync(file);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const split = (data: Buffer, n: number) => {
      const size = Math.ceil(data.length / n);
      return Array.from({ length: n }, (_, i) => data.subarray(i * size, (i + 1) * size));
    };
    const runner = (maxAttempts = 3) => new JobRunner(t.db, storage, { ffmpeg, ffprobe, maxAttempts });

    it("logs one structured direct fallback with the recording ID and still publishes", async () => {
      const settings = await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { levelLoudness: false, nameLabels: false } });
      expect(settings.status).toBe(200);
      const camera = join(dir, "camera.webm");
      execFileSync(ffmpeg, ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=1",
        "-c:v", "libvpx", camera]);
      await uploadTrack([readFileSync(camera)], { kind: "video" });
      t.tick(1000);
      await stop();
      const wrapper = join(dir, "ffmpeg.cjs");
      writeFileSync(wrapper, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.some((arg) => arg.includes("/direct-"))) process.exit(42);
process.exit(spawnSync(${JSON.stringify(ffmpeg)}, args, { stdio: "inherit" }).status ?? 1);
`, { mode: 0o700 });
      vi.stubEnv("DIRECT_COMPOSITION", "true");
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await new JobRunner(t.db, storage, { ffmpeg: wrapper, ffprobe }).drain();
        expect(await processing()).toBe("ready");
        const lines = warning.mock.calls.flat().map(String).filter((line) => line.includes("direct_composition_fallback"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain("\n");
        expect(JSON.parse(lines[0]!)).toEqual({
          event: "direct_composition_fallback", recordingId: t.recordingId,
          ffmpegExitCode: 42, reason: expect.stringMatching(/^Direct composition failed:.*exited with 42$/), elapsedMs: expect.any(Number),
        });
      } finally {
        warning.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    describe("track completion replay", () => {
      const recordingPath = () => `/studios/${t.studio.id}/recordings/${t.recordingId}`;
      const clipsPath = () => `${recordingPath()}/clips`;
      const listClips = async () => (await t.hostBrowser.get(clipsPath())).body.clips;
      const summary = async () => (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body.recordings[0];

      async function finishWithClip() {
        const trackId = await uploadTrack([media], { complete: false });
        t.tick(2000);
        await stop();
        const complete = () => t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
        const original = await complete();
        expect(original).toMatchObject({ status: 200, body: { trackId, status: "complete", lastSeq: 0, missingSeqs: [] } });
        await runner().drain();
        expect(await summary()).toMatchObject({ processing: "ready", revision: 1 });
        const made = await t.hostBrowser.post(clipsPath(), { startMs: 200, endMs: 1500, title: "Edited excerpt" }, { origin: "https://app.test" });
        expect(made.status).toBe(201);
        await runner().drain();
        const clips = await listClips();
        expect(clips).toEqual([expect.objectContaining({ id: made.body.id, status: "ready", title: "Edited excerpt", output: expect.objectContaining({ id: expect.any(String) }) })]);
        const clipFile = [...storage.objects].find(([key]) => key.startsWith(`outputs/${t.sessionId}/${t.recordingId}/${clips[0].output.id}.`));
        expect(clipFile?.[1].data.length).toBeGreaterThan(0);
        return { trackId, complete, original, clips, clipFile: clipFile! };
      }

      it("keeps the published revision and edited clip when the guest retries after Ready", async () => {
        const { complete, original, clips, clipFile: [key, file] } = await finishWithClip();
        const before = await summary();
        const downloads = vi.spyOn(storage, "downloadTo");

        expect(await complete()).toMatchObject({ status: 200, body: original.body });
        await runner().drain();

        expect.soft(await summary()).toMatchObject({ processing: "ready", revision: 1, outputs: before.outputs });
        expect.soft(await listClips()).toEqual(clips);
        expect.soft(downloads).not.toHaveBeenCalled();
        expect(storage.objects.get(key)).toEqual(file);
      });

      it("adds no revision and keeps the edited clip when the guest retries during a host-requested render", async () => {
        const { trackId, complete, original, clips, clipFile: [key, file] } = await finishWithClip();
        expect((await t.hostBrowser.post(`${recordingPath()}/process`)).status).toBe(202);
        const downloadTo = storage.downloadTo.bind(storage);
        const replay = vi.spyOn(storage, "downloadTo").mockImplementationOnce(async (source, target) => {
          expect(source).toBe(chunkStorageKey(t.sessionId, trackId, 0));
          expect(await summary()).toMatchObject({ processing: "processing", revision: 1 });
          expect(await complete()).toMatchObject({ status: 200, body: original.body });
          expect(await summary()).toMatchObject({ processing: "processing", revision: 1 });
          await downloadTo(source, target);
        });

        await runner().drain();

        expect.soft(replay).toHaveBeenCalledTimes(1);
        expect.soft(await summary()).toMatchObject({ processing: "ready", revision: 2 });
        expect.soft(await listClips()).toEqual(clips);
        expect(storage.objects.get(key)).toEqual(file);
      });

      it("keeps a clip queued while a recording render is pending", async () => {
        const { clips } = await finishWithClip();
        const { body: waiting } = await expectOk(t.hostBrowser.post(clipsPath(), { startMs: 0, endMs: 1000, title: "Waiting" }));
        await expectOk(t.hostBrowser.post(`${recordingPath()}/process`));
        await t.db.query("UPDATE jobs SET run_after = now() + interval '1 hour' WHERE type = 'process_recording' AND status = 'queued'");

        await runner().drain();
        expect(await listClips()).toEqual([waiting, ...clips]);
        expect(await summary()).toMatchObject({ processing: "queued", revision: 1 });

        await t.db.query("UPDATE jobs SET run_after = now() WHERE type = 'process_recording' AND status = 'queued'");
        await runner().drain();
        expect(await summary()).toMatchObject({ processing: "ready", revision: 2 });
        expect(await listClips()).toEqual([{ ...waiting, status: "ready", output: expect.any(Object) }, ...clips]);
      }, 15_000);

      it.each(["succeeds", "fails"] as const)("keeps a captioned recut queued while replacement transcription runs and %s", async (outcome) => {
        let onReplacementRequest: (() => Promise<void>) | undefined;
        const engine = createHttpServer(async (req, res) => {
          for await (const _ of req) { /* Receive the WAV before simulating inference. */ }
          if (onReplacementRequest) {
            await onReplacementRequest();
            if (outcome === "fails") {
              res.writeHead(400).end("Test transcription failure");
              return;
            }
          }
          const text = onReplacementRequest ? "Replacement captions." : "Original captions.";
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text }));
        });
        engine.listen(0, "127.0.0.1");
        await once(engine, "listening");
        try {
          const address = engine.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const render = new JobRunner(t.db, storage, {
            ffmpeg, ffprobe, maxAttempts: 1,
            httpAsr: { backend: "http", url: `http://127.0.0.1:${address.port}/v1/audio/transcriptions`, requestTimeoutMs: 10_000 },
          });
          const camera = join(dir, "camera.webm");
          execFileSync(ffmpeg, ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=2", "-c:v", "libvpx", camera]);
          await uploadTrack([readFileSync(camera)], { kind: "video" });
          await uploadTrack([media]);
          const lateId = await uploadTrack([], { token: t.host.token, complete: false });
          const startedAt = t.now();
          t.tick(2000);
          const lateTrack = `/sessions/${t.sessionId}/tracks/${lateId}`;
          const meta = { bytes: media.length, sha256: sha256(media) };
          await expectOk(t.call(`${lateTrack}/chunks/0/upload-url`, { ...meta, mimeType: MIME }, t.host.token));
          await expectOk(t.call(`${lateTrack}/complete`, { stoppedAt: t.now(), lastSeq: 0 }, t.host.token));
          await expectOk(stop());
          await render.drain();
          expect(await summary()).toMatchObject({ revision: 1, transcript: "ready" });
          const { body: clip } = await expectOk(t.hostBrowser.post(clipsPath(), {
            startMs: 0, endMs: 1500, title: "Captioned excerpt", captions: true,
          }));
          await render.drain();
          const [original] = await listClips();
          expect(original).toEqual({ ...clip, status: "ready", output: expect.any(Object) });

          storage.put(chunkStorageKey(t.sessionId, lateId, 0), media);
          await expectOk(t.call(`${lateTrack}/chunks/0/commit`, { ...meta, startTs: startedAt, endTs: t.now() }, t.host.token));

          let arrived!: () => void;
          let resume!: () => void;
          const transcribing = new Promise<void>((resolve) => { arrived = resolve; });
          const gate = new Promise<void>((resolve) => { resume = resolve; });
          onReplacementRequest = () => { arrived(); return gate; };
          const downloads = vi.spyOn(storage, "downloadTo");
          const replacement = render.drain();
          try {
            await Promise.race([transcribing, replacement.then(() => { throw new Error("Replacement stopped before transcription"); })]);
            expect(await summary()).toMatchObject({ revision: 2, transcript: "processing" });
            await runner().drain();
            expect(await listClips()).toEqual([clip]);
          } finally {
            resume();
            await replacement;
          }

          if (outcome === "fails") {
            expect(await summary()).toMatchObject({ revision: 2, transcript: "failed" });
            expect(await listClips()).toEqual([{ ...clip, status: "failed" }]);
          } else {
            expect(await summary()).toMatchObject({ revision: 2, transcript: "ready" });
            const [recut] = await listClips();
            expect(recut).toEqual({ ...clip, status: "ready", output: expect.any(Object) });
            expect(recut.output.id).not.toBe(original.output.id);
            const [vtt] = await t.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE file_name = 'Transcript.vtt'");
            expect(storage.objects.get(vtt!.storage_key)?.data.toString()).toContain("Replacement captions.");
            expect(downloads).toHaveBeenCalledWith(vtt!.storage_key, expect.any(String), expect.any(AbortSignal));
          }
        } finally {
          engine.close();
          engine.closeAllConnections();
          await once(engine, "close");
        }
      }, 30_000);

      it("renders again for a newly committed chunk on a finished track, once across chunk and completion retries", async () => {
        const midpoint = Math.ceil(media.length / 2);
        const first = media.subarray(0, midpoint);
        const late = media.subarray(midpoint);
        const trackId = await uploadTrack([first], { complete: false });
        const key = chunkStorageKey(t.sessionId, trackId, 1);
        const meta = { bytes: late.length, sha256: sha256(late) };
        const chunkPath = `/sessions/${t.sessionId}/tracks/${trackId}/chunks/1`;
        expect((await t.call(`${chunkPath}/upload-url`, { ...meta, mimeType: MIME })).status).toBe(200);
        storage.put(key, late);
        t.tick(2000);
        await stop();
        const complete = () => t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 1 });
        expect((await complete()).body.missingSeqs).toEqual([1]);
        await runner().drain();
        expect(await summary()).toMatchObject({ processing: "ready", revision: 1 });

        const commit = () => t.call(`${chunkPath}/commit`, { ...meta, startTs: t.now() - 1000, endTs: t.now() });
        const downloads = vi.spyOn(storage, "downloadTo");
        expect(await commit()).toMatchObject({ status: 200, body: { seq: 1 } });
        expect.soft(await summary()).toMatchObject({ processing: "queued", revision: 1 });
        await runner().drain();
        expect.soft(await summary()).toMatchObject({ processing: "ready", revision: 2 });
        expect.soft(downloads).toHaveBeenCalledWith(key, expect.any(String), expect.any(AbortSignal));

        expect(await commit()).toMatchObject({ status: 200, body: { seq: 1 } });
        expect((await complete()).status).toBe(200);
        await runner().drain();
        expect(await summary()).toMatchObject({ processing: "ready", revision: 2 });
      });

      it("keeps the same revision when a track finishes after Process now with every chunk already rendered", async () => {
        const trackId = await uploadTrack([media], { complete: false });
        t.tick(2000);
        await stop();
        expect((await t.hostBrowser.post(`${recordingPath()}/process`)).status).toBe(202);
        await runner().drain();
        const first = await summary();
        expect(first).toMatchObject({ processing: "ready", revision: 1, incompleteTracks: 1 });

        const completion = await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
        expect(completion).toMatchObject({ status: 200, body: { status: "complete", missingSeqs: [] } });
        await runner().drain();

        expect(await summary()).toMatchObject({ processing: "ready", revision: 1, incompleteTracks: 0, outputs: first.outputs });
        expect(await jobs()).toEqual([{ status: "done" }]);
      });
    });

    describe("required combined export", () => {
      const snapshot = () => t.db.query(
        "SELECT processing, revision, processed_at, raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId],
      );
      const published = () => t.db.query<{ kind: string; file_name: string; storage_key: string }>(
        "SELECT kind, file_name, storage_key FROM outputs WHERE recording_id = $1 ORDER BY id", [t.recordingId],
      );
      const raw = (trackId: string) => ({
        key: chunkStorageKey(t.sessionId, trackId, 0),
        chunks: () => t.db.query("SELECT seq FROM chunks WHERE track_id = $1", [trackId]),
      });

      function failCombined() {
        const bin = join(dir, "fail-combined");
        const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
        writeFileSync(bin, `#!/bin/bash
case "\${!#}" in
  */combined.mp4|*/combined.wav) echo 'test: combined encoder failed' >&2; exit 23 ;;
esac
exec ${quote(ffmpeg)} "$@"
`, { mode: 0o700 });
        return bin;
      }

      function camera() {
        const file = join(dir, "camera.webm");
        execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=s=160x90:r=10:d=1", "-c:v", "libvpx", file]);
        return readFileSync(file);
      }

      it.each(["audio", "video"] as const)("keeps %s originals when the required combined render fails", async (kind) => {
        const input = kind === "video" ? camera() : media;
        const track = raw(await uploadTrack([input], { kind }));
        t.tick(1000);
        await stop();

        await new JobRunner(t.db, storage, { ffmpeg: failCombined(), ffprobe, maxAttempts: 1, rawRetentionMs: 0 }).drain();

        expect.soft(await snapshot()).toEqual([{ processing: "failed", revision: 0, processed_at: null, raw_deleted_at: null }]);
        expect.soft(await published()).toEqual([]);
        expect.soft(storage.objects.get(track.key)?.data).toEqual(input);
        expect.soft(await track.chunks()).toEqual([{ seq: 0 }]);
        expect(await t.db.query("SELECT type, status, error FROM jobs WHERE recording_id = $1", [t.recordingId])).toEqual([
          { type: "process_recording", status: "failed", error: expect.stringContaining("test: combined encoder failed") },
        ]);
      });

      it("publishes and retains the combined MP4 from a camera without a microphone", async () => {
        const track = raw(await uploadTrack([camera()], { kind: "video" }));
        t.tick(1000);
        await stop();

        await new JobRunner(t.db, storage, { ffmpeg, ffprobe, rawRetentionMs: 0 }).drain();

        expect((await snapshot())[0]).toMatchObject({ processing: "ready", revision: 1, raw_deleted_at: expect.any(Date) });
        const files = await published();
        expect(files.map((o) => o.file_name).sort()).toEqual(["Combined.mp4", "Guest - video.mp4"]);
        for (const o of files) expect(storage.objects.get(o.storage_key)?.data.subarray(4, 8).toString()).toBe("ftyp");
        expect(storage.objects.has(track.key)).toBe(false);
        expect(await track.chunks()).toEqual([]);
      });

      // Both publication fences are redundant: the negative control removes both.
      it("rejects a stale worker after another attempt publishes", async () => {
        const trackId = await uploadTrack([media]);
        t.tick(2000);
        await stop();
        await runner().drain();
        const original = await published();
        expect(original).toHaveLength(2);
        const first = await t.hostBrowser.get(`/studios/${t.studio.id}/recordings/${t.recordingId}/outputs/${(await t.db.query<{ id: string }>("SELECT id FROM outputs WHERE recording_id = $1 LIMIT 1", [t.recordingId]))[0]!.id}`);
        expect(first.status).toBe(302);
        expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
        let release!: () => void;
        let reached!: () => void;
        const blocked = new Promise<void>(resolve => { reached = resolve; });
        const resume = new Promise<void>(resolve => { release = resolve; });
        const upload = storage.uploadFrom.bind(storage);
        let pause = true;
        const spy = vi.spyOn(storage, "uploadFrom").mockImplementation(async (key, path, type) => {
          const result = await upload(key, path, type);
          if (pause) { pause = false; reached(); await resume; }
          return result;
        });
        const stale = runner().drain();
        try {
          await blocked;
          expect(await published()).toEqual(original);
          for (const output of original) expect(storage.objects.has(output.storage_key)).toBe(true);
          await t.db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE recording_id = $1 AND status = 'running'", [t.recordingId]);
          await runner().drain();
          const replacement = await published();
          expect(replacement).toHaveLength(2);
          expect(replacement).not.toEqual(original);
          release();
          await stale;
          expect(await published()).toEqual(replacement);
          expect((await snapshot())[0]).toMatchObject({ processing: "ready", revision: 2 });
          for (const output of replacement) expect(storage.objects.has(output.storage_key)).toBe(true);
          expect(storage.objects.get(raw(trackId).key)?.data).toEqual(media);
        } finally { release(); await stale; spy.mockRestore(); }
      }, 30000);

      it.each(["false", "true"] as const)("keeps the previous revision on a track ENOSPC with direct=%s", async (direct) => {
        const settings = await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { levelLoudness: false, nameLabels: false } });
        expect(settings.status).toBe(200);
        const audioId = await uploadTrack([media]);
        await uploadTrack([camera()], { kind: "video" });
        t.tick(2000);
        await stop();
        vi.stubEnv("DIRECT_COMPOSITION", "false");
        await runner().drain();
        const old = await published();
        expect(old.length).toBeGreaterThan(0);
        const marker = join(dir, "disk-output-path");
        const bin = join(dir, "disk-full.cjs");
        writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(ffmpeg)}, args, { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 2);
const direct = args.includes('-filter_complex') && args.some(a => a.includes('/direct-'));
const track = args.at(-1).endsWith('/' + ${JSON.stringify(audioId)} + '.wav');
if (direct || track) {
  if (track) fs.writeFileSync(${JSON.stringify(marker)}, args.at(-1));
  process.stderr.write('No space left on device\\n');
  process.exit(28);
}
`, { mode: 0o700 });
        expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
        vi.stubEnv("DIRECT_COMPOSITION", direct);
        const upload = vi.spyOn(storage, "uploadFrom");
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          await new JobRunner(t.db, storage, { ffmpeg: bin, ffprobe, maxAttempts: 1 }).drain();
          expect(existsSync(marker)).toBe(true);
          expect(existsSync(readFileSync(marker, "utf8"))).toBe(false);
          const [job] = await t.db.query<{ status: string; error: string }>("SELECT status, error FROM jobs WHERE recording_id = $1 AND type = 'process_recording' ORDER BY created_at DESC LIMIT 1", [t.recordingId]);
          expect(job).toMatchObject({ status: "failed", error: expect.stringContaining("No space left on device") });
          expect(await published()).toEqual(old);
          expect((await snapshot())[0]).toMatchObject({ processing: "failed", revision: 1 });
          expect(upload).not.toHaveBeenCalled();
          expect(log.mock.calls.flat().map(String).some((line) => line.includes("[worker] left"))).toBe(false);
          const events = warn.mock.calls.flat().map(String).filter((line) => line.includes("direct_composition_fallback"));
          expect(events).toHaveLength(direct === "true" ? 1 : 0);
          for (const output of old) expect(storage.objects.has(output.storage_key)).toBe(true);
        } finally { upload.mockRestore(); log.mockRestore(); warn.mockRestore(); vi.unstubAllEnvs(); }
      }, 60000);

      it("cleans scratch and retries after a render write runs out of space", async () => {
        const trackId = await uploadTrack([media]);
        t.tick(2000);
        await stop();
        await runner().drain();
        const old = await published();
        expect(old).toHaveLength(2);
        const marker = join(dir, "failed-output-path");
        const bin = join(dir, "enospc-ffmpeg");
        const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
        writeFileSync(bin, `#!/bin/bash
case "\${!#}" in
  */combined.wav) printf '%s' "\${!#}" > ${quote(marker)}; printf 'partial' > "\${!#}"; echo 'No space left on device' >&2; exit 28 ;;
esac
exec ${quote(ffmpeg)} "$@"
`, { mode: 0o700 });
        expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
        await new JobRunner(t.db, storage, { ffmpeg: bin, ffprobe, maxAttempts: 2 }).drain();
        expect(existsSync(marker)).toBe(true);
        expect(existsSync(readFileSync(marker, "utf8"))).toBe(false);
        expect(await published()).toEqual(old);
        for (const output of old) expect(storage.objects.has(output.storage_key)).toBe(true);
        expect(storage.objects.get(raw(trackId).key)?.data).toEqual(media);
        const [retry] = await t.db.query<{ id: string; status: string; error: string }>("SELECT id, status, error FROM jobs WHERE recording_id = $1 AND attempts = 1 AND status = 'queued'", [t.recordingId]);
        expect(retry).toMatchObject({ status: "queued", error: expect.stringContaining("No space left on device") });
        await t.db.query("UPDATE jobs SET run_after = now() WHERE id = $1", [retry!.id]);
        await runner().drain();
        expect((await snapshot())[0]).toMatchObject({ processing: "ready", revision: 2 });
        expect(await published()).not.toEqual(old);
        expect(storage.objects.get(raw(trackId).key)?.data).toEqual(media);
      }, 30000);

      it("does not publish a partial revision after an output PUT fails", async () => {
        const trackId = await uploadTrack([media]);
        t.tick(2000);
        await stop();
        await runner().drain();
        const old = await published();
        expect(old).toHaveLength(2);
        expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
        const upload = storage.uploadFrom.bind(storage);
        let attempts = 0;
        const spy = vi.spyOn(storage, "uploadFrom").mockImplementation(async (key, path, type) => {
          expect(key.startsWith("outputs/")).toBe(true);
          if (++attempts === 2) throw new Error("test output PUT failed");
          return upload(key, path, type);
        });
        try { await new JobRunner(t.db, storage, { ffmpeg, ffprobe, maxAttempts: 2 }).drain(); }
        finally { spy.mockRestore(); }
        expect(attempts).toBe(2);
        expect((await snapshot())[0]).toMatchObject({ processing: "queued", revision: 1 });
        expect(await published()).toEqual(old);
        for (const output of old) expect(storage.objects.has(output.storage_key)).toBe(true);
        expect(storage.objects.get(raw(trackId).key)?.data).toEqual(media);
        const [retry] = await t.db.query<{ id: string; status: string; error: string }>("SELECT id, status, error FROM jobs WHERE recording_id = $1 AND attempts = 1 AND status = 'queued'", [t.recordingId]);
        expect(retry).toMatchObject({ status: "queued", error: expect.stringContaining("test output PUT failed") });
        await t.db.query("UPDATE jobs SET run_after = now() WHERE id = $1", [retry!.id]);
        await runner().drain();
        expect((await snapshot())[0]).toMatchObject({ processing: "ready", revision: 2 });
        const replacement = await published();
        expect(replacement).toHaveLength(2);
        expect(replacement).not.toEqual(old);
        for (const output of replacement) expect(storage.objects.has(output.storage_key)).toBe(true);
        expect(storage.objects.get(raw(trackId).key)?.data).toEqual(media);
      }, 30000);

      it("surfaces a claim failure and completes the still-claimable job", async () => {
        const trackId = await uploadTrack([media]);
        t.tick(2000);
        await stop();
        await runner().drain();
        const old = await published();
        expect(old).toHaveLength(2);
        expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
        let interrupted = false;
        const db: Db = {
          ...t.db,
          transaction: <T,>(fn: (tx: Queryable) => Promise<T>) => t.db.transaction(tx => fn({
            query: async <R,>(sql: string, params?: unknown[]) => {
              const result = await tx.query<R>(sql, params);
              if (!interrupted && sql.includes("attempts = attempts + 1")) {
                interrupted = true;
                throw new Error("test database connection interrupted before commit");
              }
              return result;
            },
          })),
        };
        const worker = new JobRunner(db, storage, { ffmpeg, ffprobe });
        await expect(worker.drain()).rejects.toThrow("test database connection interrupted before commit");
        expect(interrupted).toBe(true);
        expect(await t.db.query("SELECT status, attempts FROM jobs WHERE recording_id = $1 AND status = 'queued'", [t.recordingId])).toEqual([{ status: "queued", attempts: 0 }]);
        expect(await published()).toEqual(old);
        expect(storage.objects.get(raw(trackId).key)?.data).toEqual(media);
        await worker.drain();
        expect(await t.db.query("SELECT status, attempts FROM jobs WHERE recording_id = $1 ORDER BY created_at", [t.recordingId])).toEqual([{ status: "done", attempts: 1 }, { status: "done", attempts: 1 }]);
        expect((await snapshot())[0]).toMatchObject({ processing: "ready", revision: 2 });
        const replacement = await published();
        expect(replacement).toHaveLength(2);
        expect(replacement).not.toEqual(old);
        for (const output of replacement) expect(storage.objects.has(output.storage_key)).toBe(true);
        expect(storage.objects.get(raw(trackId).key)?.data).toEqual(media);
      }, 30000);

      it("keeps the previous revision on failure and replaces it when a retry succeeds", async () => {
        const settings = await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { audioOnly: true, audioFormat: "flac" } });
        expect(settings.status).toBe(200);
        const track = raw(await uploadTrack([media]));
        t.tick(2000);
        await stop();
        await runner().drain();
        const [first] = await snapshot();
        expect(first).toMatchObject({ processing: "ready", revision: 1, raw_deleted_at: null });
        const original = await published();
        expect(original.map((o) => o.file_name).sort()).toEqual(["Combined.flac", "Guest - audio.flac"]);
        for (const o of original) expect(storage.objects.get(o.storage_key)?.data.subarray(0, 4).toString()).toBe("fLaC");

        expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
        await new JobRunner(t.db, storage, { ffmpeg: failCombined(), ffprobe, maxAttempts: 2, rawRetentionMs: 0 }).drain();

        expect.soft(await snapshot()).toEqual([{ ...first, processing: "queued" }]);
        expect.soft(await published()).toEqual(original);
        for (const o of original) expect.soft(storage.objects.get(o.storage_key)?.data.subarray(0, 4).toString()).toBe("fLaC");
        expect.soft(storage.objects.get(track.key)?.data).toEqual(media);
        expect.soft(await track.chunks()).toEqual([{ seq: 0 }]);
        const [retry] = await t.db.query<{ id: string; status: string; error: string }>(
          "SELECT id, status, error FROM jobs WHERE recording_id = $1 AND type = 'process_recording' AND attempts = 1 ORDER BY created_at DESC LIMIT 1", [t.recordingId],
        );
        expect(retry).toMatchObject({ status: "queued", error: expect.stringContaining("test: combined encoder failed") });

        await t.db.query("UPDATE jobs SET run_after = now() WHERE id = $1", [retry!.id]);
        await new JobRunner(t.db, storage, { ffmpeg, ffprobe, maxAttempts: 2, rawRetentionMs: 0 }).drain();

        expect((await snapshot())[0]).toMatchObject({ processing: "ready", revision: 2, raw_deleted_at: expect.any(Date) });
        const replacement = await published();
        expect(replacement.map((o) => o.file_name).sort()).toEqual(["Combined.flac", "Guest - audio.flac"]);
        for (const o of replacement) expect(storage.objects.get(o.storage_key)?.data.subarray(0, 4).toString()).toBe("fLaC");
        for (const o of original) expect(storage.objects.has(o.storage_key)).toBe(false);
        expect(storage.objects.has(track.key)).toBe(false);
        expect(await track.chunks()).toEqual([]);
      });
    });

    it("a studio's own keeping time: the recording is deleted that many days after its files are ready, on any server", async () => {
      await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { deleteAfterDays: 7 } });
      await uploadTrack(split(media, 3));
      t.tick(2000);
      await stop();
      await runner().drain();
      expect(await processing()).toBe("ready");
      const [kept] = await t.db.query<{ days: number }>("SELECT round(extract(epoch FROM keep_until - now()) / 86400)::int AS days FROM recordings WHERE id = $1", [t.recordingId]);
      expect(kept!.days).toBe(7);
      // Its day comes: the next sweep deletes it, with no plan involved (this is a self-hosted server).
      await t.db.query("UPDATE recordings SET keep_until = now() - interval '1 minute' WHERE id = $1", [t.recordingId]);
      await runner().drain();
      expect(await t.db.query("SELECT deleted_at IS NOT NULL AS gone FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ gone: true }]);
      // And nothing is touched where no time is set.
      expect((await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { deleteAfterDays: 0 } })).status).toBe(400);
    });

    it("turns uploaded chunks into a downloadable WAV and, with no camera, a mixed WAV", async () => {
      await uploadTrack(split(media, 3));
      t.tick(2000);
      await stop();
      await runner().drain();

      expect(await processing()).toBe("ready");
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      // The timeline: every step has its time, in order, and no job is left half-way.
      const r = recordings[0];
      expect(r.uploadedAt).toEqual(expect.any(Number));
      expect(r.processingStartedAt).toBeGreaterThanOrEqual(r.uploadedAt);
      expect(r.processedAt).toBeGreaterThanOrEqual(r.processingStartedAt);
      expect(r.progress).toBeNull();
      const outputs = recordings[0].outputs;
      expect(outputs.map((o: { fileName: string }) => o.fileName)).toEqual(["Combined.wav", "Guest - audio.wav"]);
      expect(outputs[1].durationMs).toBe(2000);

      // The WAV really is in storage...
      const [row] = await t.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE file_name = 'Guest - audio.wav'");
      expect(storage.objects.get(row!.storage_key)!.data.subarray(0, 4).toString()).toBe("RIFF");
      // ...and downloads go through a signed URL that names the file.
      const dl = await t.hostBrowser.get(`/studios/${t.studio.id}/recordings/${t.recordingId}/outputs/${outputs[1].id}`);
      expect(dl.status).toBe(302);
      expect(dl.headers.get("location")).toContain(`download=${encodeURIComponent("Guest - audio.wav")}`);
      expect(await jobs()).toEqual([{ status: "done" }]);
    });

    it("replaces the files when a recording is processed again", async () => {
      await uploadTrack(split(media, 2));
      t.tick(2000);
      await stop();
      await runner().drain();
      const outputKeys = () => [...storage.objects.keys()].filter((k) => k.startsWith(`outputs/${t.sessionId}/`));
      const first = outputKeys();
      await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`);
      await runner().drain();
      expect(await t.db.query("SELECT id FROM outputs WHERE recording_id = $1", [t.recordingId])).toHaveLength(2);
      // The first run's files are gone from storage, not just from the list.
      expect(outputKeys()).toHaveLength(2);
      expect(outputKeys().filter((k) => first.includes(k))).toEqual([]);
    });

    it("schedules removing the originals only when RAW_RETENTION_DAYS is set", async () => {
      await uploadTrack(split(media, 2));
      t.tick(2000);
      await stop();
      await new JobRunner(t.db, storage, { ffmpeg, ffprobe, rawRetentionMs: 7 * 86_400_000 }).drain();
      expect(await processing()).toBe("ready");
      const [job] = await t.db.query<{ status: string; due_days: number }>(
        "SELECT status, extract(epoch FROM run_after - now()) / 86400 AS due_days FROM jobs WHERE recording_id = $1 AND type = 'purge_raw'",
        [t.recordingId],
      );
      expect(job!.status).toBe("queued");
      expect(Number(job!.due_days)).toBeGreaterThan(6.9);

      // Default (unset): processing again schedules nothing new and nothing is removed.
      await t.db.query("DELETE FROM jobs WHERE type = 'purge_raw'");
      await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`);
      await runner().drain();
      expect(await t.db.query("SELECT 1 FROM jobs WHERE type = 'purge_raw'")).toEqual([]);
    });

    it("marks the recording failed with a reason when the media is broken", async () => {
      await uploadTrack([Buffer.from("this is not a webm file")]);
      t.tick(2000);
      await stop();
      await runner(1).drain();

      expect(await processing()).toBe("failed");
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0].processingError).toMatch(/Processing failed/);
      const [job] = await t.db.query<{ status: string; error: string }>("SELECT status, error FROM jobs");
      expect(job).toMatchObject({ status: "failed", error: expect.stringMatching(/ffmpeg exited/) });
    });

    // A Safari guest's camera track finished with nothing in it on a recording of a few seconds:
    // they got no video file and nobody was told (17 Nov 2026).
    it("names a track that was recorded with nothing in it, unless another piece of theirs has something", async () => {
      await uploadTrack(split(media, 3)); // the guest's sound: fine
      await uploadTrack([], { kind: "video" }); // the guest's camera: started, finished, empty
      await uploadTrack([], { token: t.host.token }); // the host's first piece of sound: empty...
      await uploadTrack(split(media, 2), { token: t.host.token }); // ...and a second with something
      t.tick(2000);
      await stop();
      await runner().drain();
      expect(await processing()).toBe("ready");
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0].skippedTracks).toEqual([{ name: "Guest", kind: "video" }]);
      expect(recordings[0].outputs.map((o: { fileName: string }) => o.fileName).sort()).toEqual(expect.arrayContaining(["Guest - audio.wav", "Host - audio.wav"]));
    });

    it("leaves a guest's unreadable upload out, gives everyone else their files, and tells the host", async () => {
      await uploadTrack(split(media, 3)); // the guest's: fine
      await uploadTrack([Buffer.from("not media".repeat(200))], { token: t.host.token }); // the host's: junk
      t.tick(2000);
      await stop();
      await runner().drain();
      expect(await processing()).toBe("ready");
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0].skippedTracks).toEqual([{ name: "Host", kind: "audio" }]);
      expect(recordings[0].outputs.map((o: { fileName: string }) => o.fileName)).toContain("Guest - audio.wav");
      // The guest still gets their own file.
      const { body } = await t.client({ token: t.guest.token }).get(`/sessions/${t.sessionId}/my-recordings`);
      expect(body.recordings[0].files).toHaveLength(1);
    });

    it("renders again when a late track finishes during a render, so nobody is silently missing", async () => {
      await uploadTrack(split(media, 3));
      t.tick(2000);
      await stop();
      expect(await processing()).toBe("queued");
      // While the job runs (it has marked itself started), the host's late track arrives.
      let late: Promise<unknown> | null = null;
      const r = new JobRunner(t.db, storage, {
        ffmpeg, ffprobe,
        onChange: () => {
          late ??= uploadTrack(split(media, 2), { token: t.host.token });
        },
      });
      await r.drain();
      await late;
      await r.drain();
      expect(await processing()).toBe("ready");
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0].outputs.map((o: { fileName: string }) => o.fileName)).toEqual(expect.arrayContaining(["Guest - audio.wav", "Host - audio.wav"]));
      const [{ rerun_requested }] = (await t.db.query<{ rerun_requested: boolean }>("SELECT rerun_requested FROM recordings WHERE id = $1", [t.recordingId])) as [{ rerun_requested: boolean }];
      expect(rerun_requested).toBe(false);
      expect(await jobs()).toEqual([{ status: "done" }, { status: "done" }]);
      // Two sets of files were made: the second, with everyone in it, is revision 2.
      expect(recordings[0].revision).toBe(2);
    });

    it("still renders a track with a lost middle chunk (where it lands: apps/worker/test/pipeline.test.ts)", async () => {
      const parts = split(media, 4);
      const trackId = await uploadTrack(parts);
      await t.db.query("DELETE FROM chunks WHERE track_id = $1 AND seq = 2", [trackId]);
      t.tick(2000);
      await stop();
      await runner().drain();
      expect(await processing()).toBe("ready");
    });

    const whisper = process.env.WHISPER_PATH;
    const model = process.env.WHISPER_MODEL;
    const canSay = (() => {
      try {
        execFileSync("say", ["-v", "?"], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    })();

    it.skipIf(!whisper || !model || !canSay)("transcribes after processing, labelled by speaker", async () => {
      const dir = mkdtempSync(join(tmpdir(), "tapry-speech-"));
      execFileSync("say", ["-v", "Samantha", "-o", join(dir, "s.aiff"), "Thanks for having me on the show today."]);
      execFileSync(ffmpeg, ["-y", "-loglevel", "error", "-i", join(dir, "s.aiff"), "-ar", "48000", "-c:a", "libopus", join(dir, "s.webm")]);
      await uploadTrack(split(readFileSync(join(dir, "s.webm")), 3));
      t.tick(4000);
      await stop();
      const r = new JobRunner(t.db, storage, { ffmpeg, ffprobe, whisper: { whisper: whisper!, model: model!, threads: 4 } });
      await r.drain(); // processing, then the transcript job it queues

      const [rec] = await t.db.query<{ processing: string; transcript: string }>(
        "SELECT processing, transcript FROM recordings WHERE id = $1",
        [t.recordingId],
      );
      expect(rec).toEqual({ processing: "ready", transcript: "ready" });
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0].transcript).toBe("ready");
      expect(recordings[0].outputs.map((o: { fileName: string }) => o.fileName)).toEqual([
        "Combined.wav",
        "Guest - audio.wav",
        "Transcript.docx",
        "Transcript.srt",
        "Transcript.txt",
        "Transcript.vtt",
      ]);
      // The Word file holds the same words (its parts are stored uncompressed, so they're readable here).
      const [docx] = await t.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE file_name = 'Transcript.docx'");
      const word = storage.objects.get(docx!.storage_key)!.data;
      expect(word.subarray(0, 2).toString()).toBe("PK");
      expect(word.toString().toLowerCase()).toContain("thanks for having me");
      const [txt] = await t.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE file_name = 'Transcript.txt'");
      const text = storage.objects.get(txt!.storage_key)!.data.toString();
      expect(text).toMatch(/^\[00:00:0\d\] Guest: /);
      expect(text.toLowerCase()).toContain("thanks for having me");
    });

    it("queues and publishes a transcript after processing with HTTP ASR only", async () => {
      const engine = createHttpServer(async (req, res) => {
        for await (const _ of req) { /* Receive the entire WAV before simulating inference. */ }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text: "The HTTP transcript." }));
      });
      engine.listen(0, "127.0.0.1");
      await once(engine, "listening");
      try {
        const address = engine.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
        await uploadTrack(split(media, 2));
        t.tick(2000);
        await stop();
        const r = new JobRunner(t.db, storage, {
          ffmpeg, ffprobe, maxAttempts: 1,
          httpAsr: { backend: "http", url: `http://127.0.0.1:${address.port}/v1/audio/transcriptions`, model: "local-asr" },
        });
        await r.drain();
        const [job] = await t.db.query<{ status: string; error: string | null }>(
          "SELECT status, error FROM jobs WHERE recording_id = $1 AND type = 'transcribe_recording'", [t.recordingId],
        );
        expect(job).toEqual({ status: "done", error: null });
        const [output] = await t.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE file_name = 'Transcript.txt'");
        expect(storage.objects.get(output!.storage_key)?.data.toString()).toContain("Guest: The HTTP transcript.");
        expect(await processing()).toBe("ready");
      } finally {
        engine.close();
        engine.closeAllConnections();
        await once(engine, "close");
      }
    });

    it("leaves transcripts off when no Whisper model is configured", async () => {
      await uploadTrack(split(media, 2));
      t.tick(2000);
      await stop();
      await runner().drain();
      const [rec] = await t.db.query<{ transcript: string }>("SELECT transcript FROM recordings WHERE id = $1", [t.recordingId]);
      expect(rec!.transcript).toBe("off");
      expect(await t.db.query("SELECT id FROM jobs WHERE type = 'transcribe_recording'")).toEqual([]);
    });

    it("retries a failed job later instead of giving up at once", async () => {
      await uploadTrack([Buffer.from("broken")]);
      await stop();
      await runner(3).drain();
      expect(await processing()).toBe("queued");
      const [job] = await t.db.query<{ status: string; attempts: number }>("SELECT status, attempts FROM jobs");
      expect(job).toEqual({ status: "queued", attempts: 1 });
    });
  });
});
