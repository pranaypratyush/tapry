// Runs only against a real S3-compatible server: `pnpm --filter @tapry/web test:s3`.
// Proves the parts a fake can't: presigned URLs work from a plain fetch, and storage
// itself refuses uploads whose size or content differ from what was signed, and deletes
// really remove objects.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createHttpTransport, MemoryChunkStore, UploadQueue, type ChunkMeta } from "@tapry/recorder";
import { chunkStorageKey } from "@tapry/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { S3Storage } from "../src/server/storage";
import { JobRunner, type JobRunnerOptions } from "../src/server/jobs";
import { expectOk, setup, sha256 } from "./harness";
import { failGuestPublication, type InsertedGuestOutput } from "./deferred-publication";

const endpoint = process.env.S3_E2E_ENDPOINT;
const MIME = "video/webm;codecs=vp9,opus";

function s3Fixture() {
  const bucket = `tapry-e2e-${randomBytes(4).toString("hex")}`;
  const config = {
    endpoint,
    region: "us-east-1",
    bucket,
    accessKeyId: process.env.S3_E2E_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_E2E_SECRET_ACCESS_KEY!,
    forcePathStyle: true,
  };
  const storage = new S3Storage(config);
  const s3 = new S3Client({ ...config, credentials: config });
  const readObject = async (key: string) => {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  };
  return { bucket, storage, s3, readObject };
}

describe.skipIf(!endpoint)("upload API against real S3 storage", () => {
  const { bucket, storage, s3, readObject } = s3Fixture();
  let t: Awaited<ReturnType<typeof setup>>;
  let trackId: string;

  beforeAll(async () => {
    await storage.ensureBucket();
    await storage.ensureBucket(); // second call must be a no-op
    t = await setup(storage);
  });

  const newTrack = async () => {
    const res = await t.call(`/sessions/${t.sessionId}/tracks`, {
      recordingId: t.recordingId,
      kind: "video",
      mimeType: MIME,
      startedAt: t.now(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.trackId).toEqual(expect.any(String));
    expect(res.body.trackId.length).toBeGreaterThan(0);
    return res.body.trackId as string;
  };

  const signedUrl = async (seq: number, data: Buffer) => {
    const res = await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/upload-url`, {
      bytes: data.length,
      sha256: sha256(data),
      mimeType: MIME,
    });
    expect(res.status).toBe(200);
    return res.body as { url: string; headers: Record<string, string> };
  };

  const commit = (seq: number, data: Buffer) =>
    t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/commit`, {
      bytes: data.length,
      sha256: sha256(data),
      startTs: t.now(),
      endTs: t.now() + 1,
    });

  it("uploads a recording through the real recorder queue, byte for byte", async () => {
    trackId = await newTrack();
    const store = new MemoryChunkStore();
    const queue = new UploadQueue({
      store,
      transport: createHttpTransport({
        baseUrl: "https://app.test/api",
        fetch: t.fetchFor(globalThis.fetch),
        headers: () => ({ authorization: `Bearer ${t.guest.token}` }),
      }),
    });
    const start = t.now();
    const track = { sessionId: t.sessionId, trackId, kind: "video" as const, mimeType: MIME, startedAt: start };
    const originals = [randomBytes(3 * 1024 * 1024), randomBytes(1024 * 1024), randomBytes(17)];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await store.putTrack(track);
      for (const [seq, data] of originals.entries()) {
        const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.length) as ArrayBuffer;
        const meta: ChunkMeta = { sessionId: t.sessionId, trackId, seq, startTs: start + seq * 4000, endTs: start + (seq + 1) * 4000, bytes: data.length };
        await store.putChunk(meta, buf);
        queue.enqueue(meta);
      }
      queue.finishTrack({ ...track, stoppedAt: start + 12_000, lastSeq: 2 });
      await Promise.race([
        queue.drain(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Upload queue did not drain: ${String(queue.progress().lastError)}`)), 15_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      queue.close();
    }

    expect(queue.progress().lastError).toBeNull();
    for (const [seq, data] of originals.entries()) {
      expect((await readObject(chunkStorageKey(t.sessionId, trackId, seq))).equals(data)).toBe(true);
    }
    const [row] = await t.db.query<any>("SELECT status, last_seq, missing_seqs FROM tracks WHERE id = $1", [trackId]);
    expect(row).toEqual({ status: "complete", last_seq: 2, missing_seqs: [] });
  });

  describe("storage enforces what was signed", () => {
    beforeAll(async () => {
      trackId = await newTrack();
    });

    it("rejects a PUT with different content of the same size", async () => {
      const declared = randomBytes(4096);
      const tampered = randomBytes(4096);
      const { url, headers } = await signedUrl(0, declared);
      const put = await fetch(url, { method: "PUT", headers, body: tampered });
      const committed = await commit(0, declared);
      console.info(`[e2e] tampered PUT → ${put.status}; commit → ${committed.status} ${committed.body.error ?? ""}`);
      // Whichever layer catches it, wrong bytes must never be committed.
      expect(put.ok && committed.status === 200).toBe(false);
      expect(put.status).toBeGreaterThanOrEqual(400);
    });

    it("rejects a PUT with a different size", async () => {
      const declared = randomBytes(4096);
      const { url, headers } = await signedUrl(1, declared);
      const put = await fetch(url, { method: "PUT", headers, body: Buffer.concat([declared, Buffer.from("x")]) });
      const committed = await commit(1, declared);
      console.info(`[e2e] oversized PUT → ${put.status}; commit → ${committed.status} ${committed.body.error ?? ""}`);
      expect(put.ok && committed.status === 200).toBe(false);
      expect(put.status).toBeGreaterThanOrEqual(400);
    });

    it("rejects a PUT that drops the signed checksum header", async () => {
      const data = randomBytes(1024);
      const { url } = await signedUrl(2, data);
      const put = await fetch(url, { method: "PUT", headers: { "content-type": MIME }, body: data });
      console.info(`[e2e] PUT without checksum header → ${put.status}`);
      expect(put.status).toBeGreaterThanOrEqual(400);
    });

    it("rejects a PUT to a URL whose signature was altered", async () => {
      const data = randomBytes(1024);
      const { url, headers } = await signedUrl(3, data);
      const forged = url.replace(/00000003\.chunk/, "00000099.chunk");
      const put = await fetch(forged, { method: "PUT", headers, body: data });
      expect(put.status).toBe(403);
    });

    it("accepts the honest upload after the rejected attempts", async () => {
      const data = randomBytes(4096);
      const { url, headers } = await signedUrl(0, data);
      const put = await fetch(url, { method: "PUT", headers, body: data });
      expect(put.status).toBe(200);
      expect((await commit(0, data)).status).toBe(200);
      expect((await readObject(chunkStorageKey(t.sessionId, trackId, 0))).equals(data)).toBe(true);
    });
  });

  describe("deleting", () => {
    const put = (Key: string) => s3.send(new PutObjectCommand({ Bucket: bucket, Key, Body: "x" }));
    const list = async (Prefix: string) =>
      ((await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix }))).Contents ?? []).map((o) => o.Key);

    it("deletes by prefix, past one listing page and one DeleteObjects batch, and nothing outside it", async () => {
      const keys = Array.from({ length: 1005 }, (_, i) => `purge-test/rec/${String(i).padStart(5, "0")}.chunk`);
      for (let i = 0; i < keys.length; i += 50) await Promise.all(keys.slice(i, i + 50).map(put));
      await put("purge-test/recording-other/keep.chunk"); // shares the text "purge-test/rec" but not the folder

      expect(await storage.deletePrefix("purge-test/rec/")).toBe(1005);
      expect(await list("purge-test/")).toEqual(["purge-test/recording-other/keep.chunk"]);
      expect(await storage.deletePrefix("purge-test/rec/")).toBe(0);
    });

    it("deletes listed keys, ignoring ones already gone", async () => {
      await put("delete-test/a");
      await storage.delete(["delete-test/a", "delete-test/never-existed"]);
      expect(await list("delete-test/")).toEqual([]);
    });
  });
});

describe.skipIf(!endpoint || process.env.DEFERRED_GUEST_VIDEO !== "true")("deferred guest video on real S3", () => {
  const { bucket, storage, s3, readObject } = s3Fixture();
  beforeAll(() => storage.ensureBucket());

  const rawRetentionMs = 86_400_000;
  const deferredWorker = (test: Awaited<ReturnType<typeof setup>>, opts: Partial<JobRunnerOptions> = {}) =>
    new JobRunner(test.db, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", deferredGuestVideo: true, rawRetentionMs, ...opts });

  async function archive(test: Awaited<ReturnType<typeof setup>>, path: string, cookie: string) {
    const response = await test.fetchFor(globalThis.fetch)(`https://app.test/api${path}/zip`, { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    const script = `
import hashlib, io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
  assert archive.testzip() is None, "invalid ZIP CRC"
  print(json.dumps({"manifest": archive.read("About these files.txt").decode(),
                    "hashes": {name: hashlib.sha256(archive.read(name)).hexdigest() for name in archive.namelist()}}))
`;
    return JSON.parse(execFileSync("python3", ["-I", "-c", script], {
      input: Buffer.from(await response.arrayBuffer()), timeout: 10000, encoding: "utf8",
    })) as { manifest: string; hashes: Record<string, string> };
  }

  async function publishCombinedFirst(test: Awaited<ReturnType<typeof setup>>, dir: string) {
    await expectOk(test.hostBrowser.patch(`/studios/${test.studio.id}`, {
      settings: { exportSelection: { version: 1, mode: "combined-first" }, videoQuality: "720p", frameRate: "24" },
    }));
    const source = join(dir, "camera.webm");
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=24:d=1.25",
      "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-an", source,
    ], { timeout: 15000 });
    const data = await readFile(source);
    const mimeType = "video/webm;codecs=vp9";
    const { trackId } = (await expectOk(test.call(`/sessions/${test.sessionId}/tracks`, {
      recordingId: test.recordingId, kind: "video", mimeType, startedAt: test.now(),
    }))).body;
    const track = `/sessions/${test.sessionId}/tracks/${trackId}`;
    const meta = { bytes: data.length, sha256: sha256(data) };
    const signed = (await expectOk(test.call(`${track}/chunks/0/upload-url`, { ...meta, mimeType }))).body;
    const put = await fetch(signed.url, { method: "PUT", headers: signed.headers, body: new Uint8Array(data) });
    expect(put.ok).toBe(true);
    await expectOk(test.call(`${track}/chunks/0/commit`, { ...meta, startTs: test.now(), endTs: test.now() + 1250 }));
    test.tick(1250);
    await expectOk(test.call(`${track}/complete`, { stoppedAt: test.now(), lastSeq: 0 }));
    await expectOk(test.client({ token: test.host.token }).post(`/sessions/${test.sessionId}/recordings/${test.recordingId}/stop`));
    const worker = deferredWorker(test);
    await worker.drain();
    return { worker, trackId };
  }

  it("renders and archives a guest MP4, keeps exports through raw purge, then deletes the ready recording", async () => {
    const test = await setup(storage, { deferredGuestVideo: true, rawRetentionMs, allowSignup: true });
    const dir = await mkdtemp(join(tmpdir(), "tapry-deferred-s3-"));
    try {
      const { worker, trackId } = await publishCombinedFirst(test, dir);

      const summaryPath = `/recordings/${test.recordingId}`;
      const path = `/studios/${test.studio.id}${summaryPath}`;
      const cookie = [...test.hostBrowser.jar].map(([key, value]) => `${key}=${value}`).join("; ");
      const initial = (await expectOk(test.hostBrowser.get(summaryPath))).body;
      expect(initial).toMatchObject({
        processing: "ready", revision: 1, deferredGuestVideos: [{ guestId: test.guest.participantId, state: "available" }],
      });
      expect(initial.outputs.map((output: { kind: string }) => output.kind)).toEqual(["combined"]);
      const guestFile = "Guest - video.mp4";
      const before = await archive(test, path, cookie);
      expect(before.manifest).toContain("Separate guest videos omitted for Guest.");
      expect(before.hashes).not.toHaveProperty([guestFile]);
      expect(await test.hostBrowser.post(`${path}/guests/${test.guest.participantId}/video`, { revision: 1 }))
        .toMatchObject({ status: 202, body: { state: "queued" } });
      await worker.drain();

      const ready = (await expectOk(test.hostBrowser.get(summaryPath))).body;
      expect(ready.revision).toBe(1);
      expect(ready.deferredGuestVideos).toEqual([
        expect.objectContaining({ guestId: test.guest.participantId, state: "ready", outputId: expect.any(String) }),
      ]);
      const downloadPath = `${path}/outputs/${ready.deferredGuestVideos[0].outputId}`;
      const anonymous = await test.client().get(downloadPath);
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.has("location")).toBe(false);
      const outsider = test.client();
      await expectOk(outsider.post("/auth/signup", { email: "outsider@example.test", name: "Outsider", password: "another correct horse" }));
      const refused = await outsider.get(downloadPath);
      expect(refused.status).toBe(404);
      expect(refused.headers.has("location")).toBe(false);
      const download = await test.hostBrowser.get(downloadPath);
      expect(download.status).toBe(302);
      const mp4 = await fetch(download.headers.get("location")!);
      expect(mp4.status).toBe(200);
      expect(mp4.headers.get("content-type")).toBe("video/mp4");
      const bytes = Buffer.from(await mp4.arrayBuffer());
      const file = join(dir, "download.mp4");
      await writeFile(file, bytes);
      const probe = JSON.parse(execFileSync("ffprobe", [
        "-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", file,
      ], { timeout: 10000, encoding: "utf8" }));
      expect(probe.streams.map((stream: { codec_type: string }) => stream.codec_type)).toEqual(["video"]);
      expect(Number(probe.format.duration)).toBeGreaterThan(0);

      const after = await archive(test, path, cookie);
      expect(after.manifest).not.toContain("Separate guest videos omitted for Guest.");
      expect(after.hashes[guestFile]).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(after.hashes["Combined.mp4"]).toBe(before.hashes["Combined.mp4"]);
      const rawKey = chunkStorageKey(test.sessionId, trackId, 0);
      expect(await storage.head(rawKey)).not.toBeNull();
      const due = await test.db.query(
        "UPDATE jobs SET run_after = now() WHERE recording_id = $1 AND type = 'purge_raw' AND status = 'queued' RETURNING id",
        [test.recordingId],
      );
      expect(due).toHaveLength(1);
      await worker.drain();
      expect(await test.db.query("SELECT raw_deleted_at FROM recordings WHERE id = $1", [test.recordingId]))
        .toEqual([{ raw_deleted_at: expect.any(Date) }]);
      expect(await storage.head(rawKey)).toBeNull();
      const afterPurge = await archive(test, path, cookie);
      expect(afterPurge.hashes[guestFile]).toBe(after.hashes[guestFile]);
      expect(afterPurge.hashes["Combined.mp4"]).toBe(after.hashes["Combined.mp4"]);

      const exported = await test.db.query<{ storage_key: string }>(
        "SELECT storage_key FROM outputs WHERE recording_id = $1 ORDER BY kind", [test.recordingId],
      );
      expect(exported).toHaveLength(2);
      for (const { storage_key } of exported) expect(await storage.head(storage_key)).not.toBeNull();
      expect((await test.hostBrowser.del(path)).status).toBe(204);
      const removedDownload = await test.hostBrowser.get(downloadPath);
      expect(removedDownload.status).toBe(404);
      expect(removedDownload.headers.has("location")).toBe(false);
      expect((await test.fetchFor(globalThis.fetch)(`https://app.test/api${path}/zip`, { headers: { cookie } })).status).toBe(404);
      await worker.drain();
      for (const { storage_key } of exported) expect(await storage.head(storage_key)).toBeNull();
      const formerLink = await fetch(download.headers.get("location")!);
      expect(formerLink.status).toBe(404);
    } finally {
      await test.db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

  it("rolls back failed guest publication and sweeps the real staged object", async () => {
    const test = await setup(storage, { deferredGuestVideo: true, rawRetentionMs });
    const dir = await mkdtemp(join(tmpdir(), "tapry-deferred-s3-failure-"));
    try {
      await publishCombinedFirst(test, dir);
      const path = `/studios/${test.studio.id}/recordings/${test.recordingId}`;
      const cookie = [...test.hostBrowser.jar].map(([key, value]) => `${key}=${value}`).join("; ");
      const before = await archive(test, path, cookie);
      expect(await test.hostBrowser.post(`${path}/guests/${test.guest.participantId}/video`, { revision: 1 }))
        .toMatchObject({ status: 202, body: { state: "queued" } });
      const worker = deferredWorker(test, { maxAttempts: 1 });
      let inserted: InsertedGuestOutput | undefined;
      let stagedSize: number | undefined;
      const failure = failGuestPublication(test.db, async (output) => {
        inserted = output;
        stagedSize = (await storage.head(output.storage_key))?.bytes;
        worker.stop(); // Check retained staging before a different drain sweeps it.
      });
      const deleteOnce = vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("Injected transient staged-object DELETE failure"));
      try {
        await worker.drain();
        expect(inserted).toMatchObject({ id: expect.any(String), storage_key: expect.any(String) });
        expect(stagedSize).toBe(inserted!.bytes);
        expect(stagedSize).toBeGreaterThan(0);
        expect(deleteOnce).toHaveBeenCalledTimes(1);
        expect(deleteOnce).toHaveBeenCalledWith([inserted!.storage_key]);
      } finally {
        deleteOnce.mockRestore();
        failure.mockRestore();
      }

      // The INSERT ran and S3 holds the bytes, but no client can download an unpublished object.
      expect(await test.db.query("SELECT kind FROM outputs WHERE recording_id = $1", [test.recordingId])).toEqual([{ kind: "combined" }]);
      const refused = await test.hostBrowser.get(`${path}/outputs/${inserted!.id}`);
      expect(refused.status).toBe(404);
      expect(refused.headers.has("location")).toBe(false);
      expect(await archive(test, path, cookie)).toEqual(before);
      expect(await storage.head(inserted!.storage_key)).toMatchObject({ bytes: stagedSize });
      expect(await test.db.query("SELECT staged_key, state, attempts FROM deferred_guest_video_work WHERE recording_id = $1", [test.recordingId]))
        .toEqual([{ staged_key: inserted!.storage_key, state: "failed", attempts: 1 }]);

      await deferredWorker(test, { deferredGuestVideo: false }).drain();

      expect(await storage.head(inserted!.storage_key)).toBeNull();
      expect(await archive(test, path, cookie)).toEqual(before);
      expect(await test.db.query("SELECT staged_key, state FROM deferred_guest_video_work WHERE recording_id = $1", [test.recordingId]))
        .toEqual([{ staged_key: null, state: "failed" }]);
      expect(await test.db.query("SELECT 1 FROM deferred_guest_video_cleanup WHERE recording_id = $1", [test.recordingId])).toEqual([]);
    } finally {
      await test.db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

  it("sweeps an abandoned staged object and preserves a published key", async () => {
    const test = await setup(storage, { deferredGuestVideo: true });
    try {
      const prefix = `outputs/${test.sessionId}/${test.recordingId}/`;
      const abandoned = prefix + "abandoned.mp4";
      const published = prefix + "published.mp4";
      const publishedBody = "published bytes";
      for (const [key, body] of [[abandoned, "abandoned bytes"], [published, publishedBody]] as const) {
        await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
        expect(await storage.head(key)).toMatchObject({ bytes: body.length });
      }
      await test.db.query(
        `INSERT INTO outputs (id, recording_id, participant_id, kind, file_name, content_type, storage_key, bytes)
         VALUES ('qualification-output', $1, $2, 'video', 'Guest - video.mp4', 'video/mp4', $3, $4)`,
        [test.recordingId, test.guest.participantId, published, publishedBody.length],
      );
      await test.db.query(
        `INSERT INTO deferred_guest_video_work (recording_id, expected_revision, guest_id, recipe, state, staged_key)
         VALUES ($1, 1, $2, $3, 'failed', $4)`,
        [test.recordingId, test.guest.participantId, { selection: { version: 1, mode: "combined-first" } }, abandoned],
      );
      // A retired key can still be referenced by a committed publication after a lost database response.
      await test.db.query("INSERT INTO deferred_guest_video_cleanup (storage_key, recording_id) VALUES ($1, $2)", [published, test.recordingId]);
      await deferredWorker(test, { deferredGuestVideo: false }).drain();

      expect(await storage.head(abandoned)).toBeNull();
      expect((await readObject(published)).toString()).toBe(publishedBody);
      expect(await test.db.query("SELECT staged_key, state FROM deferred_guest_video_work WHERE recording_id = $1", [test.recordingId]))
        .toEqual([{ staged_key: null, state: "failed" }]);
      expect(await test.db.query("SELECT storage_key FROM deferred_guest_video_cleanup WHERE recording_id = $1", [test.recordingId]))
        .toEqual([]);
    } finally {
      await test.db.close();
    }
  }, 30000);
});
