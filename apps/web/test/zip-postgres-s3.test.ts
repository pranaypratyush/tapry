import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
import { S3Storage } from "../src/server/storage";
import { expectOk, setup, sha256 } from "./harness";

const serverUrl = process.env.TAPRY_DISPOSABLE_PG_URL;
const endpoint = process.env.S3_E2E_ENDPOINT;
const ffmpeg = process.env.TAPRY_TEST_FFMPEG ?? "ffmpeg";

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release };
}

describe.skipIf(!serverUrl || !endpoint)("ZIP downloads on PostgreSQL and S3", () => {
  it("finishes the original ZIP after reprocessing publishes and reclaims the old revision", async () => {
    const id = randomUUID().replaceAll("-", "");
    const database = `zip_${id}`;
    const admin = new pg.Client({ connectionString: serverUrl });
    const url = new URL(serverUrl!);
    url.pathname = `/${database}`;
    const dir = await mkdtemp(join(tmpdir(), "zip-lifetime-"));
    const bucket = `zip-${id}`;
    const storage = new S3Storage({
      endpoint, bucket, region: "us-east-1", forcePathStyle: true,
      accessKeyId: process.env.S3_E2E_ACCESS_KEY_ID!,
      secretAccessKey: process.env.S3_E2E_SECRET_ACCESS_KEY!,
    });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      await storage.ensureBucket();
      const t = await setup(storage, { dbUrl: url.href });
      try {
        const path = join(dir, "source.webm");
        execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", path], { timeout: 10_000 });
        const data = await readFile(path);
        const mimeType = "audio/webm;codecs=opus";
        const base = `/sessions/${t.sessionId}/tracks`;
        const { trackId } = (await expectOk(t.call(base, { recordingId: t.recordingId, kind: "audio", mimeType, startedAt: t.now() }))).body;
        const track = `${base}/${trackId}`;
        const meta = { bytes: data.length, sha256: sha256(data) };
        const signed = (await expectOk(t.call(`${track}/chunks/0/upload-url`, { ...meta, mimeType }))).body;
        expect((await fetch(signed.url, { method: "PUT", headers: signed.headers, body: new Uint8Array(data) })).ok).toBe(true);
        await expectOk(t.call(`${track}/chunks/0/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1000 }));
        t.tick(1000);
        await expectOk(t.call(`${track}/complete`, { stoppedAt: t.now(), lastSeq: 0 }));
        await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));

        const worker = new JobRunner(t.db, storage, { ffmpeg, ffprobe: "ffprobe", databaseUrl: url.href });
        const state = async () => (await t.db.query("SELECT revision, processing FROM recordings WHERE id = $1", [t.recordingId]))[0];
        const manifest = () => t.db.query<{ storage_key: string; file_name: string }>(
          "SELECT storage_key, file_name FROM outputs WHERE recording_id = $1 ORDER BY (kind = 'combined') DESC, file_name", [t.recordingId],
        );
        await worker.drain();
        expect(await state()).toEqual({ revision: 1, processing: "ready" });
        const prior = await manifest();
        expect(prior.length).toBeGreaterThan(1);
        const hashes = Object.fromEntries(await Promise.all(prior.map(async ({ file_name, storage_key }) => [
          file_name, sha256(Buffer.from(await new Response(await storage.openRead(storage_key)).arrayBuffer())),
        ])));

        // Pause between entries, after the first object has streamed and before the next S3 GET.
        const paused = barrier();
        const resume = barrier();
        const openRead = storage.openRead.bind(storage);
        const reads: string[] = [];
        const tap = vi.spyOn(storage, "openRead").mockImplementation(async (key, signal) => {
          reads.push(key);
          if (reads.length === 2) {
            paused.release();
            await resume.reached;
          }
          return openRead(key, signal);
        });
        const cookie = [...t.hostBrowser.jar].map(([k, v]) => `${k}=${v}`).join("; ");
        const prefix = `/studios/${t.studio.id}/recordings/${t.recordingId}`;
        const res = await t.fetchFor()(`https://app.test/api${prefix}/zip`, { headers: { host: "app.test", cookie } });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-disposition")).toContain("UTC - r1.zip");
        const body = res.arrayBuffer();
        try {
          await Promise.race([paused.reached, body.then(() => { throw new Error("ZIP ended before reaching the second object"); })]);
          expect(reads).toEqual(prior.slice(0, 2).map((row) => row.storage_key));
          await expectOk(t.hostBrowser.post(`${prefix}/process`));
          await worker.drain();
          expect(await state()).toEqual({ revision: 2, processing: "ready" });
          const current = await manifest();
          expect(current.map((row) => row.file_name)).toEqual(prior.map((row) => row.file_name));
          expect(current.every((row) => !prior.some((old) => old.storage_key === row.storage_key))).toBe(true);

          resume.release();
          const zip = Buffer.from(await body);
          expect(zip.length).toBe(Number(res.headers.get("content-length")));
          const entries = JSON.parse(execFileSync("python3", ["-I", "-c", `
import hashlib, io, json, sys, zipfile
z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
assert z.testzip() is None
print(json.dumps({
    "about": z.read("About these files.txt").decode(),
    "hashes": {name: hashlib.sha256(z.read(name)).hexdigest() for name in json.loads(sys.argv[1])}
}))
`, JSON.stringify(Object.keys(hashes))], { input: zip }).toString());
          expect(entries.about).toMatch(/^About these files: .*\nRevision 1,/);
          expect(entries.hashes).toEqual(hashes);
          expect(reads).toEqual(prior.map((row) => row.storage_key));

          await worker.drain();
          for (const { storage_key } of prior) expect(await storage.head(storage_key)).toBeNull();
          for (const { storage_key } of current) expect(await storage.head(storage_key)).not.toBeNull();
          expect(await t.db.query("SELECT storage_key FROM processing_output_cleanup")).toEqual([]);
        } finally {
          resume.release();
          await body.catch(() => {});
          tap.mockRestore();
        }
      } finally {
        await t.db.close();
        await storage.deletePrefix("");
      }
    } finally {
      try { await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`); }
      finally {
        await admin.end();
        await rm(dir, { recursive: true, force: true });
      }
    }
  }, 40_000);
});
