import { execFile, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { chunkStorageKey } from "@tapry/shared";
import { build } from "esbuild";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";
import type { Fault } from "./processing-fault-child";

const serverUrl = process.env.TAPRY_DISPOSABLE_PG_URL;
const exec = promisify(execFile);
const ffmpeg = process.env.TAPRY_TEST_FFMPEG ?? "ffmpeg";

describe.skipIf(!serverUrl)("processing faults on disposable PostgreSQL", () => {
  let suite: string;
  let worker: string;
  let input: Buffer;

  beforeAll(async () => {
    suite = await mkdtemp(join(tmpdir(), "processing-faults-"));
    worker = join(suite, "worker.cjs");
    const media = join(suite, "guest.webm");
    await build({
      entryPoints: ["test/processing-fault-child.ts"], outfile: worker, bundle: true,
      platform: "node", target: "node22", format: "cjs", external: ["pg-native", "@electric-sql/pglite"],
    });
    await exec(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", media]);
    input = await readFile(media);
  });

  afterAll(async () => {
    if (suite) await rm(suite, { recursive: true, force: true });
  });

  async function fixture(run: (f: Awaited<ReturnType<typeof prepare>>) => Promise<void>, enqueueRerender = true, durationMs = 1000) {
    const database = `processing_faults_${randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Client({ connectionString: serverUrl });
    const url = new URL(serverUrl!);
    url.pathname = `/${database}`;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      const f = await prepare(url.href, enqueueRerender, durationMs);
      try { await run(f); }
      finally { await f.cleanup(); }
    } finally {
      try { await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`); }
      finally { await admin.end(); }
    }
  }

  async function prepare(dbUrl: string, enqueueRerender: boolean, durationMs: number) {
    const root = await mkdtemp(join(suite, "scenario-"));
    const scratch = join(root, "scratch");
    const storage = new FakeStorage();
    const t = await setup(storage, { dbUrl });
    const children = new Set<() => Promise<void>>();

    async function cleanup() {
      await Promise.all([...children].map((stop) => stop()));
      await t.db.close();
    }

    try {
      await mkdir(scratch);
      const mediaType = "audio/webm;codecs=opus";
      const base = `/sessions/${t.sessionId}/tracks`;
      const { trackId } = (await expectOk(t.call(base, { recordingId: t.recordingId, kind: "audio", mimeType: mediaType, startedAt: t.now() }))).body;
      const track = `${base}/${trackId}`;
      const meta = { bytes: input.length, sha256: sha256(input) };
      await expectOk(t.call(`${track}/chunks/0/upload-url`, { ...meta, mimeType: mediaType }));
      const rawKey = chunkStorageKey(t.sessionId, trackId, 0);
      storage.put(rawKey, input, mediaType);
      await mkdir(dirname(join(root, rawKey)), { recursive: true });
      await writeFile(join(root, rawKey), input);
      await expectOk(t.call(`${track}/chunks/0/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1000 }));
      t.tick(durationMs);
      await expectOk(t.call(`${track}/complete`, { stoppedAt: t.now(), lastSeq: 0 }));
      await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));

      const launch = (fault: Fault = "none") => {
        const child = fork(worker, [dbUrl, root, fault], {
          env: { ...process.env, TMPDIR: scratch },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        });
        let log = "";
        child.stdout!.on("data", (chunk) => { log += chunk; });
        child.stderr!.on("data", (chunk) => { log += chunk; });
        const exited = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
        const stop = async () => { child.kill("SIGKILL"); await exited; };
        children.add(stop);
        const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
        child.once("close", () => { clearTimeout(timeout); children.delete(stop); });
        return {
          paused: () => Promise.race([
            once(child, "message").then(([message]) => {
              expect(message).toMatchObject({ fault });
              return message as { fault: Fault; key?: string };
            }),
            exited.then(() => { throw new Error(`Worker exited before ${fault}: ${log}`); }),
          ]),
          resume: () => child.send("resume"),
          success: async () => {
            expect(await exited, log).toEqual([0, null]);
            return log;
          },
          kill: async () => {
            await stop();
            expect(await exited, log).toEqual([null, "SIGKILL"]);
          },
        };
      };

      const prefix = `outputs/${t.sessionId}/${t.recordingId}`;
      const files = async () => (await readdir(join(root, prefix))).sort().map((name) => `${prefix}/${name}`);
      const manifest = () => t.db.query<{ storage_key: string; bytes: number; kind: string }>(
        "SELECT storage_key, bytes, kind FROM outputs WHERE recording_id = $1 ORDER BY kind", [t.recordingId],
      );
      const snapshot = async () => Promise.all((await manifest()).map(async (row) => ({
        ...row, data: await readFile(join(root, row.storage_key)),
      })));
      const state = async () => (await t.db.query("SELECT revision, processing, processing_error FROM recordings WHERE id = $1", [t.recordingId]))[0];
      const job = async () => (await t.db.query<{ id: string; status: string; attempts: number; error: string | null }>(
        "SELECT id, status, attempts, error FROM jobs WHERE recording_id = $1 AND type = 'process_recording' ORDER BY created_at DESC LIMIT 1", [t.recordingId],
      ))[0]!;
      const enqueue = () => expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/process`));
      const clipsPath = `/studios/${t.studio.id}/recordings/${t.recordingId}/clips`;
      const enqueueClip = (title: string, startMs = 0, endMs = 1000) => expectOk(t.hostBrowser.post(
        clipsPath, { startMs, endMs, title },
      ));
      const listClips = async () => (await expectOk(t.hostBrowser.get(clipsPath))).body.clips;
      const uploadLateTrack = async () => {
        const startedAt = t.now() - durationMs;
        const { trackId } = (await expectOk(t.call(base, {
          recordingId: t.recordingId, kind: "audio", mimeType: mediaType, startedAt,
        }, t.host.token))).body;
        const lateTrack = `${base}/${trackId}`;
        const key = chunkStorageKey(t.sessionId, trackId, 0);
        await expectOk(t.call(`${lateTrack}/chunks/0/upload-url`, { ...meta, mimeType: mediaType }, t.host.token));
        await expectOk(t.call(`${lateTrack}/complete`, { stoppedAt: startedAt + 1000, lastSeq: 0 }, t.host.token));
        storage.put(key, input, mediaType);
        await mkdir(dirname(join(root, key)), { recursive: true });
        await writeFile(join(root, key), input);
        await expectOk(t.call(`${lateTrack}/chunks/0/commit`, {
          ...meta, startTs: startedAt, endTs: startedAt + 1000,
        }, t.host.token));
      };
      const expire = () => t.db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE status = 'running'");
      const assertPublished = async () => {
        const current = await snapshot();
        expect(current.map((row) => row.kind)).toEqual(["audio", "combined"]);
        for (const { storage_key, bytes, data } of current) {
          expect(bytes).toBeGreaterThan(0);
          expect(data.byteLength).toBe(bytes);
          await exec(ffmpeg, ["-v", "error", "-xerror", "-i", join(root, storage_key), "-f", "null", "-"]);
        }
        return current;
      };
      const assertNoOrphans = async () => {
        expect(await files()).toEqual((await manifest()).map((row) => row.storage_key).sort());
      };

      // Establish a real previous publication using the same worker, media and storage.
      await launch().success();
      const prior = await assertPublished();
      expect(await state()).toEqual({ revision: 1, processing: "ready", processing_error: null });
      if (enqueueRerender) await enqueue();
      return { launch, files, snapshot, state, job, enqueue, enqueueClip, listClips, uploadLateTrack, expire, assertPublished, assertNoOrphans, prior, cleanup, root, db: t.db, recordingId: t.recordingId };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  it("reclaims complete and partial staging objects after SIGKILL mid-upload and retries once", () => fixture(async (f) => {
    const active = f.launch("upload");
    const { key } = await active.paused();
    const partial = await readFile(join(f.root, key!));
    expect(partial.byteLength).toBeGreaterThan(0);
    expect(partial.byteLength).toBeLessThan(Math.min(...f.prior.map((row) => row.bytes)));
    expect(await f.files()).toHaveLength(4);
    const running = await f.job();
    expect(running).toMatchObject({ status: "running", attempts: 1 });
    await active.kill();
    await f.launch().success(); // Lease is live despite process death.
    expect(await f.job()).toEqual(running);
    expect(await f.snapshot()).toEqual(f.prior);
    expect(await f.files()).toHaveLength(4);
    await f.expire();
    await f.launch().success();
    expect(await f.job()).toMatchObject({ id: running.id, status: "done", attempts: 2, error: null });
    expect(await f.state()).toEqual({ revision: 2, processing: "ready", processing_error: null });
    await f.assertPublished();
    await f.assertNoOrphans();
  }), 40_000);

  it("reclaims a partial clip upload after SIGKILL while preserving the published clip", () => fixture(async (f) => {
    await f.enqueueClip("First");
    await f.enqueueClip("Second");
    const active = f.launch("upload");
    const { key } = await active.paused();
    const partial = await readFile(join(f.root, key!));
    const prior = (await f.snapshot()).filter((row) => row.kind === "clip");
    expect(prior).toHaveLength(1);
    expect(partial.byteLength).toBeGreaterThan(0);
    expect(partial.byteLength).toBeLessThan(prior[0]!.bytes);

    await active.kill();
    await f.launch().success();
    expect(await readFile(join(f.root, key!))).toEqual(partial); // The original lease is still live.
    await f.expire();
    await f.launch().success();
    const clips = (await f.snapshot()).filter((row) => row.kind === "clip");
    expect(clips).toHaveLength(2);
    expect(clips).toEqual(expect.arrayContaining(prior));
    expect(await f.db.query("SELECT status FROM clips WHERE recording_id = $1", [f.recordingId]))
      .toEqual([{ status: "ready" }, { status: "ready" }]);
    await f.assertNoOrphans();
    expect(await f.db.query("SELECT storage_key FROM processing_output_cleanup")).toEqual([{ storage_key: key }]);

    await f.db.query("UPDATE processing_output_cleanup SET retired_at = now() - interval '25 hours', run_after = now()");
    await f.launch().success();
    expect(await f.db.query("SELECT storage_key FROM processing_output_cleanup")).toEqual([]);
    await f.assertNoOrphans();
  }, false), 40_000);

  it("preserves edited clips and recuts them after a genuine media change", () => fixture(async (f) => {
    const { body: excerpt } = await f.enqueueClip("Edited excerpt", 120, 1120);
    const { body: beyondEnd } = await f.enqueueClip("Original ending", 850, 1850);
    await f.launch().success();
    expect(await f.listClips()).toEqual([
      { ...excerpt, status: "ready", output: expect.any(Object) },
      { ...beyondEnd, status: "ready", output: expect.any(Object) },
    ]);
    const { body: first } = await f.enqueueClip("First waiting excerpt", 25, 1025);
    const { body: second } = await f.enqueueClip("Second waiting excerpt", 50, 1050);
    const oldWorker = f.launch("upload");
    const { key: staleKey } = await oldWorker.paused();
    const priorClips = (await f.snapshot()).filter((row) => row.kind === "clip");
    expect(priorClips).toHaveLength(3);

    // Model a shorter replacement timeline while exercising a real late upload
    // and publication. The upload itself advances media_version and queues the render.
    await f.db.query("UPDATE recordings SET stopped_at = started_at + 1200 WHERE id = $1", [f.recordingId]);
    await f.uploadLateTrack();
    expect(await f.state()).toMatchObject({ revision: 1, processing: "queued" });
    const render = f.launch("commit");
    await render.paused();
    expect(await f.state()).toEqual({ revision: 2, processing: "ready", processing_error: null });
    const [publication] = await f.db.query<{ duration_ms: number; changed: boolean }>(
      `SELECT o.duration_ms::int, r.published_media_version > 1 AND r.published_media_version = r.media_version AS changed
       FROM recordings r JOIN outputs o ON o.recording_id = r.id WHERE r.id = $1 AND o.kind = 'combined'`,
      [f.recordingId],
    );
    expect(publication).toEqual({ duration_ms: 1200, changed: true });
    expect(await f.listClips()).toEqual([first, second, excerpt, { ...beyondEnd, status: "failed" }]);
    const ledger = await f.db.query("SELECT storage_key, job_id FROM processing_output_cleanup");
    expect(ledger).toEqual(expect.arrayContaining(priorClips.map(({ storage_key }) => ({ storage_key, job_id: null }))));
    expect(ledger).toContainEqual({ storage_key: staleKey, job_id: expect.any(String) });

    oldWorker.resume();
    await oldWorker.success();
    render.resume();
    await render.success();

    expect(await f.listClips()).toEqual([
      ...[first, second, excerpt].map((clip) => ({ ...clip, status: "ready", output: expect.any(Object) })),
      { ...beyondEnd, status: "failed" },
    ]);
    const clips = (await f.snapshot()).filter((row) => row.kind === "clip");
    expect(clips).toHaveLength(3);
    expect(clips.every(({ storage_key, bytes }) =>
      bytes > 0 && storage_key !== staleKey && !priorClips.some((old) => old.storage_key === storage_key),
    )).toBe(true);
    await f.assertNoOrphans();
  }, false, 2000), 40_000);

  it("fences a stale worker resumed after a replacement claim publishes", () => fixture(async (f) => {
    const stale = f.launch("upload");
    await stale.paused();
    await f.expire();
    await f.launch().success();
    const current = await f.assertPublished();
    expect(await f.job()).toMatchObject({ status: "done", attempts: 2 });
    stale.resume();
    await stale.success();
    expect(await f.state()).toEqual({ revision: 2, processing: "ready", processing_error: null });
    expect(await f.snapshot()).toEqual(current);
    await f.assertNoOrphans();
  }), 40_000);

  it("fences a superseded claim with the same attempt number and processing start", () => fixture(async (f) => {
    const stale = f.launch("upload");
    await stale.paused();
    expect(await f.files()).toHaveLength(4);

    const ownership = async (id: string) => (await f.db.query(
      `SELECT j.status, j.attempts, j.run_after::text AS claimed_at,
              r.processing_started_at::text AS started_at
       FROM jobs j JOIN recordings r ON r.id = j.recording_id WHERE j.id = $1`, [id],
    ))[0]!;
    const { id } = await f.job();
    const original = await ownership(id);
    expect(original).toMatchObject({ status: "running", attempts: 1, started_at: expect.any(String) });

    // Reproduce the refund and a replacement claiming the existing job, then
    // hold that replacement before startProcessing changes the recording.
    await f.db.transaction(async (tx) => {
      await tx.query("UPDATE jobs SET attempts = attempts - 1, locked_until = now() - interval '1 second' WHERE id = $1", [id]);
      await tx.query(
        `UPDATE jobs SET attempts = attempts + 1, run_after = clock_timestamp(),
                         locked_until = now() + interval '10 minutes'
         WHERE id = $1 AND status = 'running' AND locked_until < now()`, [id],
      );
    });
    const replacement = await ownership(id);
    expect(replacement).toEqual({ ...original, claimed_at: expect.any(String) });
    expect(replacement.claimed_at).not.toBe(original.claimed_at);

    await f.launch().success();
    expect(await ownership(id)).toEqual(replacement);
    await f.assertNoOrphans(); // The sweep reclaimed the superseded claim's staged keys.

    stale.resume();
    await stale.success();
    expect(await f.state()).toEqual({ revision: 1, processing: "processing", processing_error: null });
    expect(await ownership(id)).toEqual(replacement);
    expect(await f.snapshot()).toEqual(f.prior);
    await f.assertNoOrphans();
  }), 40_000);

  it.each(["commit", "rollback"] as const)("recovers a worker killed before the ambiguous %s outcome is returned", (fault) => fixture(async (f) => {
    const active = f.launch(fault);
    await active.paused();
    expect(await f.files()).toHaveLength(4);
    const settled = await f.snapshot();
    const running = await f.job();
    expect(running).toMatchObject({ status: fault === "commit" ? "done" : "running", attempts: 1 });
    if (fault === "commit") {
      expect(settled.map((row) => row.storage_key)).not.toEqual(f.prior.map((row) => row.storage_key));
      for (const row of f.prior) expect(await readFile(join(f.root, row.storage_key))).toEqual(row.data);
    } else {
      expect(settled).toEqual(f.prior);
    }
    await active.kill();
    await f.expire();
    await f.launch().success();
    expect(await f.job()).toMatchObject({ id: running.id, status: "done", attempts: fault === "commit" ? 1 : 2 });
    expect(await f.state()).toEqual({ revision: 2, processing: "ready", processing_error: null });
    if (fault === "commit") expect(await f.snapshot()).toEqual(settled);
    await f.assertPublished();
    await f.assertNoOrphans();
  }), 40_000);

  it.each(["socket-commit", "socket-rollback"] as const)("reconciles an actual PostgreSQL disconnect at %s", (fault) => fixture(async (f) => {
    const active = f.launch(fault);
    await active.paused();
    expect(await f.files()).toHaveLength(4);
    if (fault === "socket-commit") {
      // The SQL client has paused reads. A separate connection must see the
      // committed revision before the worker's transport is dropped.
      const deadline = Date.now() + 5000;
      while ((await f.job()).status === "running" && Date.now() < deadline) await delay(25);
      expect(await f.job()).toMatchObject({ status: "done", attempts: 1 });
    } else {
      expect(await f.job()).toMatchObject({ status: "running", attempts: 1 });
    }
    const settled = await f.snapshot();
    if (fault === "socket-commit") {
      expect(settled.map((row) => row.storage_key)).not.toEqual(f.prior.map((row) => row.storage_key));
    } else {
      expect(settled).toEqual(f.prior);
    }

    active.resume();
    const log = await active.success();
    expect(log).toContain("publication outcome ambiguous");
    expect(log).toContain("Test disconnected the PostgreSQL COMMIT socket");
    expect(await f.snapshot()).toEqual(settled);

    if (fault === "socket-rollback") {
      expect(await f.job()).toMatchObject({ status: "queued", attempts: 1, error: expect.stringContaining("COMMIT socket") });
      await f.db.query("UPDATE jobs SET run_after = now() WHERE status = 'queued'");
      await f.launch().success();
    }
    expect(await f.job()).toMatchObject({ status: "done", attempts: fault === "socket-commit" ? 1 : 2, error: null });
    expect(await f.state()).toEqual({ revision: 2, processing: "ready", processing_error: null });
    await f.assertPublished();
    await f.assertNoOrphans();

    // Finish the retirement window without sleeping a day.
    await f.db.query("UPDATE processing_output_cleanup SET retired_at = now() - interval '25 hours', run_after = now()");
    await f.launch().success();
    expect(await f.db.query("SELECT storage_key FROM processing_output_cleanup")).toEqual([]);
    await f.assertNoOrphans();
  }), 40_000);

  it("keeps referenced keys even when a due cleanup row names a different recording", () => fixture(async (f) => {
    const [sameRecording, differentRecording] = f.prior;
    const orphan = sameRecording!.storage_key + ".orphan";
    await writeFile(join(f.root, orphan), sameRecording!.data);
    await f.db.query(
      `INSERT INTO processing_output_cleanup (storage_key, recording_id) VALUES ($1, $4), ($2, 'other_recording'), ($3, $4)`,
      [sameRecording!.storage_key, differentRecording!.storage_key, orphan, f.recordingId],
    );

    // Run the actual sweep, with no queued render to change the manifest.
    await f.launch().success();
    expect(await f.snapshot()).toEqual(f.prior);
    await f.assertNoOrphans();
    expect(await f.db.query("SELECT storage_key FROM processing_output_cleanup")).toEqual([]);
  }, false), 40_000);

  it.each(["scratch-full", "publication-full"] as const)("reports %s ENOSPC, preserves prior bytes and processes again after space returns", (fault) => fixture(async (f) => {
    await f.launch(fault).success();
    expect(await f.job()).toMatchObject({ status: "failed", attempts: 1, error: expect.stringContaining("ENOSPC") });
    expect(await f.state()).toMatchObject({ revision: 1, processing: "failed", processing_error: expect.any(String) });
    expect(await f.snapshot()).toEqual(f.prior);
    await f.assertNoOrphans();

    await f.enqueue();
    await f.launch().success();
    expect(await f.job()).toMatchObject({ status: "done", attempts: 1, error: null });
    expect(await f.state()).toEqual({ revision: 2, processing: "ready", processing_error: null });
    await f.assertPublished();
    await f.assertNoOrphans();
  }), 40_000);
});
