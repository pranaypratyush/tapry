import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
import { S3Storage } from "../src/server/storage";
import { TimelineExports } from "../src/server/timeline-export";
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

it.skipIf(!serverUrl)("orders the ZIP snapshot and lease with publication in both directions", async () => {
  const database = `zip_locks_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  const url = new URL(serverUrl!);
  url.pathname = `/${database}`;
  const writer = new pg.Client({ connectionString: url.href });

  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    await writer.connect();
    const t = await setup(undefined, { dbUrl: url.href });
    try {
      await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
      await t.db.query("UPDATE recordings SET processing = 'ready', revision = 1 WHERE id = $1", [t.recordingId]);
      await t.db.query(
        `INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes)
         VALUES ('out_1', $1, 'combined', 'Original.mp4', 'video/mp4', 'revision-1', 1)`,
        [t.recordingId],
      );
      const cookie = [...t.hostBrowser.jar].map(([key, value]) => `${key}=${value}`).join("; ");
      const download = () => t.api.downloadZip(new Request("https://app.test", { headers: { host: "app.test", cookie } }), {
        studioId: t.studio.id, recordingId: t.recordingId,
      });
      const reached = barrier();
      const proceed = barrier();
      const all = TimelineExports.prototype.all;
      const pause = vi.spyOn(TimelineExports.prototype, "all").mockImplementationOnce(async function (this: TimelineExports, ...args) {
        reached.release();
        await proceed.reached;
        return all.apply(this, args);
      });
      const pending = download();
      try {
        await Promise.race([reached.reached, pending.then(() => { throw new Error("ZIP finished before the snapshot barrier"); })]);
        await expect(writer.query("SELECT id FROM recordings WHERE id = $1 FOR UPDATE NOWAIT", [t.recordingId])).rejects.toMatchObject({ code: "55P03" });
        expect(await t.db.query("SELECT storage_key FROM zip_download_leases")).toEqual([]);
      } finally {
        proceed.release();
        const response = await pending;
        await response.body?.cancel();
        pause.mockRestore();
      }

      await writer.query("BEGIN");
      await writer.query("UPDATE recordings SET revision = 2 WHERE id = $1", [t.recordingId]);
      await writer.query("UPDATE outputs SET storage_key = 'revision-2' WHERE recording_id = $1", [t.recordingId]);
      const { rows: writerPid } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const next = download();
      try {
        await vi.waitFor(async () => {
          const waiters = await t.db.query(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
            [writerPid[0]!.pid],
          );
          expect(waiters).toHaveLength(1);
        }, { timeout: 2500 });
        await writer.query("COMMIT");
        const response = await next;
        expect(response.status).toBe(200);
        expect(response.headers.get("content-disposition")).toContain("UTC - r2.zip");
        expect(await t.db.query(
          "SELECT storage_key, expires_at BETWEEN now() + interval '14 minutes 59 seconds' AND now() + interval '15 minutes 1 second' AS idle_limit FROM zip_download_leases",
        )).toEqual([{ storage_key: "revision-2", idle_limit: true }]);
      } finally {
        await writer.query("ROLLBACK");
        const response = await next;
        await response.body?.cancel();
      }
      const owner = (await expectOk(t.hostBrowser.get("/auth/me"))).body.user;
      const lease = await t.services.processing.leaseZip(owner, t.studio.id, t.recordingId);
      try {
        await t.db.query("UPDATE zip_download_leases SET expires_at = now() + interval '1 minute'");
        expect(await lease.renew(14 * 60_000)).toBe(true);
        expect(await t.db.query(
          "SELECT expires_at BETWEEN now() + interval '13 minutes 59 seconds' AND now() + interval '14 minutes 1 second' AS renewed FROM zip_download_leases",
        )).toEqual([{ renewed: true }]);
        expect(await lease.renew(25 * 60 * 60_000)).toBe(true);
        expect(await t.db.query(
          "SELECT expires_at BETWEEN now() + interval '23 hours 59 minutes' AND now() + interval '24 hours' AS capped FROM zip_download_leases",
        )).toEqual([{ capped: true }]);
        await t.db.query("UPDATE zip_download_leases SET expires_at = now() - interval '1 second'");
        expect(await lease.renew(14 * 60_000)).toBe(false);
      } finally {
        await lease.release();
      }
    } finally {
      await t.db.close();
    }
  } finally {
    await writer.end();
    try { await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`); }
    finally { await admin.end(); }
  }
});
