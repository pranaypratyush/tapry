import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkStorageKey } from "@tapry/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobRunner } from "../src/server/jobs";
import { FakeStorage, setup, sha256 } from "./harness";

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
  async function uploadTrack(parts: Buffer[], opts: { complete?: boolean; token?: string; kind?: "audio" | "video"; mimeType?: string } = {}) {
    const token = opts.token ?? t.guest.token;
    const mimeType = opts.mimeType ?? (opts.kind === "video" ? "video/webm;codecs=vp8" : MIME);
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

    const failAacRunner = () => {
      const failAac = join(mkdtempSync(join(tmpdir(), "tapry-aac-fail-")), "ffmpeg");
      const ffmpegCommand = `'${ffmpeg.replaceAll("'", "'\\''")}'`;
      writeFileSync(failAac, `#!/bin/sh\nfor last; do :; done\ncase "$last" in *.m4a) exit 1;; esac\nexec ${ffmpegCommand} "$@"\n`);
      chmodSync(failAac, 0o700);
      return new JobRunner(t.db, storage, { ffmpeg: failAac, ffprobe, maxAttempts: 1, rawRetentionMs: 0 });
    };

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
      const [published] = await t.db.query<{ published_waiting_tracks: unknown }>("SELECT published_waiting_tracks FROM recordings WHERE id = $1", [t.recordingId]);
      expect(published!.published_waiting_tracks).toEqual([]);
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

    it("publishes a selected MKV archive and keeps the combined MP4 for playback", async () => {
      const directory = mkdtempSync(join(tmpdir(), "tapry-proc-archive-"));
      const camera = join(directory, "camera.mp4");
      execFileSync(ffmpeg, ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
        "-t", "1", "-c:v", "libx264", camera]);
      const recordingUrl = `/studios/${t.studio.id}/recordings/${t.recordingId}`;
      expect((await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { archiveEncoder: "libx265", videoQuality: "720p" } })).status).toBe(200);
      await uploadTrack([media]);
      await uploadTrack([readFileSync(camera)], { kind: "video", mimeType: "video/mp4" });
      t.tick(1000);
      await stop();
      // A profile written before archive audio existed keeps the AAC default.
      await t.db.query("UPDATE recordings SET archive_profile = archive_profile - 'audio' WHERE id = $1", [t.recordingId]);
      expect((await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { archiveAudio: "opus" } })).status).toBe(200);
      await runner().drain();
      expect(await processing()).toBe("ready");
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0].outputs).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "combined", fileName: "Combined.mp4", contentType: "video/mp4" }),
        expect.objectContaining({ kind: "archive", fileName: "Combined archive.mkv", contentType: "video/x-matroska" }),
      ]));
      expect(recordings[0].publishedEncoders).toEqual({ video: { actual: "libx264", fallback: false }, archive: "libx265" });
      const archive = recordings[0].outputs.find((output: { kind: string }) => output.kind === "archive");
      const download = await t.hostBrowser.get(`${recordingUrl}/outputs/${archive.id}`);
      expect(download.status).toBe(302);
      expect(download.headers.get("location")).toContain("download=Combined%20archive.mkv");
      const [row] = await t.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE id = $1", [archive.id]);
      const data = storage.objects.get(row!.storage_key)!.data;
      expect(data.subarray(0, 4).toString("hex")).toBe("1a45dfa3");
      const archivePath = join(directory, "archive.mkv");
      writeFileSync(archivePath, data);
      expect(execFileSync(ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name", "-of", "default=nw=1:nk=1", archivePath], { encoding: "utf8" }).trim()).toBe("aac");
      expect((await t.hostBrowser.post(`${recordingUrl}/process`)).status).toBe(202);
      await new JobRunner(t.db, storage, { ffmpeg: "/nonexistent/ffmpeg", ffprobe, maxAttempts: 1 }).drain();
      expect(await processing()).toBe("failed");
      const after = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body.recordings[0];
      expect(after.revision).toBe(recordings[0].revision);
      expect(after.publishedEncoders).toEqual(recordings[0].publishedEncoders);
    });

    it("keeps the archive profile across late uploads and refreshes it for a new manual job", async () => {
      const directory = mkdtempSync(join(tmpdir(), "tapry-profile-"));
      const camera = join(directory, "camera.mp4");
      execFileSync(ffmpeg, ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30", "-t", "1", "-c:v", "libx264", camera]);
      const studioUrl = `/studios/${t.studio.id}`;
      const recordingUrl = `${studioUrl}/recordings/${t.recordingId}`;
      expect((await t.hostBrowser.patch(studioUrl, { settings: { archiveEncoder: "libx265", archiveQuality: "high", archiveAudio: "flac", videoQuality: "720p" } })).status).toBe(200);
      await uploadTrack([readFileSync(camera)], { kind: "video", mimeType: "video/mp4" });
      const late = await uploadTrack([media], { complete: false });
      t.tick(1000);
      await stop();
      expect((await t.hostBrowser.post(`${recordingUrl}/process`)).status).toBe(202);
      expect((await t.hostBrowser.patch(studioUrl, { settings: { archiveEncoder: null, archiveQuality: "balanced", archiveAudio: "opus" } })).status).toBe(200);
      // A conflicting manual request cannot change the queued job's profile.
      expect((await t.hostBrowser.post(`${recordingUrl}/process`)).status).toBe(202);
      const profile = async () => (await t.db.query<{ archive_profile: unknown }>("SELECT archive_profile FROM recordings WHERE id = $1", [t.recordingId]))[0]!.archive_profile;
      expect(await profile()).toEqual({ version: 1, encoder: "libx265", quality: "high", audio: "flac" });
      const archiveCount = async () => (await t.db.query("SELECT id FROM outputs WHERE recording_id = $1 AND kind = 'archive'", [t.recordingId])).length;
      await runner().drain();
      expect(await processing()).toBe("ready");
      expect(await archiveCount()).toBe(1);
      await t.call(`/sessions/${t.sessionId}/tracks/${late}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
      expect(await profile()).toEqual({ version: 1, encoder: "libx265", quality: "high", audio: "flac" });
      await runner().drain();
      expect(await processing()).toBe("ready");
      expect(await archiveCount()).toBe(1);
      expect((await t.hostBrowser.post(`${recordingUrl}/process`)).status).toBe(202);
      expect(await profile()).toEqual({ version: 1, encoder: null, quality: "balanced", audio: "opus" });
      await runner().drain();
      expect(await processing()).toBe("ready");
      expect(await archiveCount()).toBe(0);
    });

    it("publishes opt-in AAC mix and guest downloads without replacing the FLAC files", async () => {
      const recordingUrl = `/studios/${t.studio.id}/recordings/${t.recordingId}`;
      expect((await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { aacAudio: true, audioFormat: "flac" } })).status).toBe(200);
      await uploadTrack(split(media, 2));
      t.tick(2000);
      await stop();
      await runner().drain();
      expect(await processing()).toBe("ready");
      const { recordings } = (await t.hostBrowser.get(`/studios/${t.studio.id}/recordings`)).body;
      expect(recordings[0].outputs).toHaveLength(4);
      expect(recordings[0].outputs).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "combined", fileName: "Combined.flac", contentType: "audio/flac" }),
        expect.objectContaining({ kind: "audio", fileName: "Guest - audio.flac", contentType: "audio/flac" }),
        expect.objectContaining({ kind: "audio_delivery", fileName: "Combined.m4a", contentType: "audio/mp4" }),
        expect.objectContaining({ kind: "audio_delivery", fileName: "Guest - audio.m4a", contentType: "audio/mp4" }),
      ]));
      const mixedAac = recordings[0].outputs.find((o: { fileName: string }) => o.fileName === "Combined.m4a");
      const download = await t.hostBrowser.get(`${recordingUrl}/outputs/${mixedAac.id}`);
      expect(download.status).toBe(302);
      expect(download.headers.get("location")).toContain("download=Combined.m4a");
      const guest = await t.client({ token: t.guest.token }).get(`/sessions/${t.sessionId}/my-recordings`);
      expect(guest.body.recordings[0].files.map((f: { kind: string; fileName: string }) => [f.kind, f.fileName])).toEqual([
        ["audio", "Guest - audio.flac"], ["audio", "Guest - audio.m4a"],
      ]);
    });

    it("keeps the previous revision and raw uploads when a requested AAC encode fails", async () => {
      const recordingUrl = `/studios/${t.studio.id}/recordings/${t.recordingId}`;
      const ownUrl = `/sessions/${t.sessionId}/my-recordings`;
      const guest = t.client({ token: t.guest.token });
      await uploadTrack(split(media, 2));
      t.tick(2000);
      await stop();
      await runner().drain();
      const keys = () => t.db.query("SELECT storage_key FROM outputs WHERE recording_id = $1 ORDER BY storage_key", [t.recordingId]);
      const prior = await keys();
      expect(prior).toHaveLength(2);
      const share = await t.hostBrowser.put(`${recordingUrl}/share`, { enabled: true, transcript: false }, { origin: "https://app.test" });
      expect(share.status).toBe(200);
      const { code } = share.body;
      const publicMedia = (shareCode: string) => t.fetchFor()(`https://app.test/api/share/${shareCode}/media`, { redirect: "manual" });
      const before = await publicMedia(code);
      expect(before.status).toBe(302);
      const guestBefore = (await guest.get(ownUrl)).body.recordings[0].files;
      expect(guestBefore.map((f: { fileName: string }) => f.fileName)).toEqual(["Guest - audio.wav"]);
      expect((await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { aacAudio: true } })).status).toBe(200);
      await t.hostBrowser.post(`${recordingUrl}/process`);
      await failAacRunner().drain();

      const [recording] = await t.db.query(
        "SELECT processing, processing_error, revision, raw_deleted_at, skipped_tracks FROM recordings WHERE id = $1",
        [t.recordingId],
      );
      expect(recording).toEqual({ processing: "failed", processing_error: expect.stringContaining("standalone AAC audio"), revision: 1, raw_deleted_at: null, skipped_tracks: [] });
      expect(await keys()).toEqual(prior);
      expect(await t.services.share.view(code)).toMatchObject({ media: "audio" });
      const after = await publicMedia(code);
      expect([after.status, after.headers.get("location")]).toEqual([302, before.headers.get("location")]);
      expect(storage.objects.get(new URL(after.headers.get("location")!).pathname.slice(1))!.data.subarray(0, 4).toString()).toBe("RIFF");
      expect((await guest.get(ownUrl)).body.recordings[0]).toMatchObject({ processing: "failed", files: guestBefore });
      expect(storage.objects.get(new URL(guestBefore[0].url).pathname.slice(1))!.data.subarray(0, 4).toString()).toBe("RIFF");
      expect((await t.client().get(ownUrl)).status).toBe(401);
      expect((await publicMedia("wrong-share-code")).status).toBe(404);

      await t.hostBrowser.put(`${recordingUrl}/share`, { enabled: false, transcript: false }, { origin: "https://app.test" });
      expect((await publicMedia(code)).status).toBe(404);
      await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { guestDownloads: false } });
      expect((await guest.get(ownUrl)).body).toMatchObject({ downloads: false, recordings: [] });
    });

    it("does not publish links when the first AAC generation fails", async () => {
      const recordingUrl = `/studios/${t.studio.id}/recordings/${t.recordingId}`;
      await t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { aacAudio: true } });
      await uploadTrack(split(media, 2));
      t.tick(2000);
      await stop();
      const share = await t.hostBrowser.put(`${recordingUrl}/share`, { enabled: true, transcript: false }, { origin: "https://app.test" });
      expect(share.status).toBe(200);
      await failAacRunner().drain();

      const [recording] = await t.db.query("SELECT processing, revision, raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
      expect(recording).toEqual({ processing: "failed", revision: 0, raw_deleted_at: null });
      expect(await t.services.share.view(share.body.code)).toBeNull();
      const shareMedia = await t.fetchFor()(`https://app.test/api/share/${share.body.code}/media`, { redirect: "manual" });
      expect(shareMedia.status).toBe(404);
      const guest = await t.client({ token: t.guest.token }).get(`/sessions/${t.sessionId}/my-recordings`);
      expect(guest.body.recordings[0]).toMatchObject({ processing: "failed", files: [] });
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

    it("keeps the archive profile when a running manual request asks for a rerun", async () => {
      const studioUrl = `/studios/${t.studio.id}`;
      const processUrl = `${studioUrl}/recordings/${t.recordingId}/process`;
      expect((await t.hostBrowser.patch(studioUrl, { settings: { archiveEncoder: "libx265", archiveQuality: "high" } })).status).toBe(200);
      await uploadTrack(split(media, 2));
      t.tick(2000);
      await stop();
      const downloadTo = storage.downloadTo.bind(storage);
      let requested = false;
      storage.downloadTo = async (key, path) => {
        if (!requested) {
          requested = true;
          expect((await t.hostBrowser.patch(studioUrl, { settings: { archiveEncoder: null, archiveQuality: "balanced" } })).status).toBe(200);
          expect((await t.hostBrowser.post(processUrl)).status).toBe(202);
          expect((await t.hostBrowser.post(processUrl, { filters: false })).status).toBe(202);
          const [row] = await t.db.query<{ archive_profile: unknown; rerun_requested: boolean }>("SELECT archive_profile, rerun_requested FROM recordings WHERE id = $1", [t.recordingId]);
          expect(row).toEqual({ archive_profile: { version: 1, encoder: "libx265", quality: "high", audio: "aac" }, rerun_requested: true });
        }
        return downloadTo(key, path);
      };
      await runner().drain();
      expect(requested).toBe(true);
      expect(await processing()).toBe("ready");
      expect(await jobs()).toEqual([{ status: "done" }, { status: "done" }]);
      expect((await t.db.query<{ archive_profile: unknown }>("SELECT archive_profile FROM recordings WHERE id = $1", [t.recordingId]))[0]!.archive_profile).toEqual({ version: 1, encoder: "libx265", quality: "high", audio: "aac" });
    });

    it("snapshots a track completed before its chunks are collected", async () => {
      await uploadTrack(split(media, 2), { token: t.host.token });
      const lateId = await uploadTrack(split(media, 2), { complete: false });
      t.tick(2000);
      await stop();
      expect((await t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`)).status).toBe(202);
      const downloadTo = storage.downloadTo.bind(storage);
      let completed = false;
      storage.downloadTo = async (key, path) => {
        if (!completed) {
          completed = true;
          await t.db.query("UPDATE tracks SET status = 'complete' WHERE id = $1", [lateId]);
        }
        return downloadTo(key, path);
      };
      await runner().drain();
      expect(completed).toBe(true);
      const [published] = await t.db.query<{ published_waiting_tracks: unknown }>("SELECT published_waiting_tracks FROM recordings WHERE id = $1", [t.recordingId]);
      expect(published!.published_waiting_tracks).toEqual([]);
      const cookie = [...t.hostBrowser.jar].map(([k, v]) => `${k}=${v}`).join("; ");
      const res = await t.fetchFor()(`https://app.test/api/studios/${t.studio.id}/recordings/${t.recordingId}/zip`, { headers: { host: "app.test", cookie } });
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).toString()).toContain("Missing from these files: nothing.");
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
