import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/server/db";
import { JobRunner } from "../src/server/jobs";
import { expectOk, FakeStorage, setup } from "./harness";

const serverUrl = process.env.TAPRY_DISPOSABLE_PG_URL;
const ffmpeg = process.env.TAPRY_TEST_FFMPEG ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";

function pause<T>() {
  let arrive!: (value: T) => void;
  let resume!: () => void;
  const reached = new Promise<T>((resolve) => { arrive = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  return {
    hold: async (value: T) => { arrive(value); await gate; },
    wait: (run: Promise<void>) => Promise.race([
      reached,
      run.then(() => { throw new Error("Clip worker exited before reaching the gate"); }),
    ]),
    resume,
  };
}

async function prepare(dbUrl: string, storage: FakeStorage) {
  const t = await setup(storage, { dbUrl });
  try {
    t.tick(5000);
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
    const { stdout: combined } = await promisify(execFile)(ffmpeg, [
      "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-f", "wav", "pipe:1",
    ], { encoding: "buffer" });
    const source = `outputs/${t.sessionId}/${t.recordingId}/combined.wav`;
    storage.put(source, combined, "audio/wav");
    await t.db.query("UPDATE recordings SET processing = 'ready', processed_at = now() WHERE id = $1", [t.recordingId]);
    const insertSource = () => t.db.query(
      "INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes) VALUES ('out_combined', $1, 'combined', 'Combined.wav', 'audio/wav', $2, $3)",
      [t.recordingId, source, combined.length],
    );
    await insertSource();
    await expectOk(t.hostBrowser.post(`/studios/${t.studio.id}/recordings/${t.recordingId}/clips`, { startMs: 0, endMs: 1000 }));
    const job = async () => (await t.db.query<{ id: string; status: string; attempts: number; claimed_at: string; lease: string }>(
      `SELECT id, status, attempts, run_after::text AS claimed_at, locked_until::text AS lease
       FROM jobs WHERE recording_id = $1 AND type = 'clip_recording'`, [t.recordingId],
    ))[0]!;
    const clip = async () => (await t.db.query<{ status: string; storage_key: string | null }>(
      `SELECT c.status, o.storage_key FROM clips c LEFT JOIN outputs o ON c.output_id = o.id WHERE c.recording_id = $1`, [t.recordingId],
    ))[0]!;
    return { db: t.db, job, clip, insertSource, source };
  } catch (error) {
    await t.db.close();
    throw error;
  }
}

async function fixture(run: (f: Awaited<ReturnType<typeof prepare>> & {
  storage: FakeStorage; replacement: JobRunner;
}) => Promise<void>) {
  const database = `clip_worker_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  const url = new URL(serverUrl!);
  url.pathname = `/${database}`;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    const storage = new FakeStorage();
    const f = await prepare(url.href, storage);
    try {
      const replacementDb = await openDb(url.href);
      try {
        const replacement = new JobRunner(replacementDb, storage, { ffmpeg, ffprobe });
        await run({ ...f, storage, replacement });
      } finally {
        await replacementDb.close();
      }
    } finally {
      await f.db.close();
    }
  } finally {
    try { await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`); }
    finally { await admin.end(); }
  }
}

describe.skipIf(!serverUrl)("clip worker on disposable PostgreSQL", () => {
  it.each([
    "shutdown release", "shutdown refund", "renewal", "per-clip failure",
    "batch retry", "batch failure", "settlement",
  ] as const)("blocks stale %s after a refunded takeover", (action) => fixture(async (f) => {
    const first = new JobRunner(f.db, f.storage, {
      ffmpeg, ffprobe, lockMs: 30_000, maxAttempts: action === "batch failure" ? 1 : 3,
    });
    const stale = pause<void>();
    const next = pause<void>();
    const originalDownload = f.storage.downloadTo.bind(f.storage);
    const download = vi.spyOn(f.storage, "downloadTo");
    const query = f.db.query.bind(f.db);
    let renewal: Promise<unknown> | undefined;
    vi.spyOn(f.db, "query").mockImplementation(async (sql, params) => {
      const pending = query(sql, params);
      if (sql.startsWith("UPDATE jobs SET locked_until = now() +")) renewal = pending;
      const result = await pending;
      if (action === "settlement" && sql.includes("kind = 'combined' LIMIT 1")) await stale.hold();
      return result;
    });

    if (action === "settlement") {
      await f.db.query("DELETE FROM outputs WHERE id = 'out_combined'");
    } else {
      download.mockImplementationOnce(async (key, path) => {
        await stale.hold();
        if (action === "batch retry" || action === "batch failure") throw new Error("Test download failure");
        if (action === "per-clip failure") await writeFile(path, "invalid WAV");
        else await originalDownload(key, path);
      });
    }
    download.mockImplementationOnce(async (key, path) => {
      await next.hold();
      await originalDownload(key, path);
    });

    if (action === "renewal") vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const originalRun = first.drain();
    let nextRun: Promise<void> | undefined;
    let shutdown: Promise<string | null> | undefined;
    try {
      await stale.wait(originalRun);
      const original = await f.job();
      expect(original).toMatchObject({ status: "running", attempts: 1 });
      if (action === "settlement") await f.insertSource();
      await f.db.query("UPDATE jobs SET attempts = attempts - 1, locked_until = now() - interval '1 second' WHERE id = $1", [original.id]);
      nextRun = f.replacement.drain();
      await next.wait(nextRun);
      const replacement = await f.job();
      expect(replacement).toMatchObject({ id: original.id, status: "running", attempts: original.attempts });
      expect(replacement.claimed_at).not.toBe(original.claimed_at);

      if (action === "shutdown refund") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        shutdown = first.shutdown();
        await vi.advanceTimersByTimeAsync(8000);
        expect(await shutdown).toBeNull();
        vi.useRealTimers();
      } else if (action === "shutdown release") {
        shutdown = first.shutdown();
      } else {
        first.stop();
        if (action === "renewal") {
          await vi.advanceTimersByTimeAsync(10_000);
          expect(renewal).toBeDefined();
          await renewal;
          expect(await f.job()).toEqual(replacement);
        }
      }
      stale.resume();
      await originalRun;
      if (shutdown) expect(await shutdown).toBeNull();

      expect(await f.job()).toEqual(replacement);
      expect(await f.clip()).toEqual({ status: "queued", storage_key: null });
      next.resume();
      await nextRun;
      expect(await f.job()).toMatchObject({ id: original.id, status: "done" });
      expect(await f.clip()).toMatchObject({ status: "ready", storage_key: expect.any(String) });
    } finally {
      stale.resume();
      next.resume();
      await Promise.allSettled([originalRun, nextRun, shutdown]);
      vi.useRealTimers();
    }
  }));

  it.each(["an aborted upload", "a lost claim with a failed delete"] as const)(
    "reclaims the unpublished object after %s", (fault) => fixture(async (f) => {
      const first = new JobRunner(f.db, f.storage, { ffmpeg, ffprobe });
      const staged = pause<string>();
      const upload = f.storage.uploadFrom.bind(f.storage);
      vi.spyOn(f.storage, "uploadFrom").mockImplementationOnce(async (...args) => {
        const bytes = await upload(...args);
        await staged.hold(args[0]);
        return bytes;
      });
      const remove = f.storage.delete.bind(f.storage);
      let failedDeletes = 0;
      let blockedKey: string | undefined;
      vi.spyOn(f.storage, "delete").mockImplementation(async (keys) => {
        if (blockedKey && keys.includes(blockedKey)) {
          failedDeletes += 1;
          throw new Error("Test storage delete failure");
        }
        return remove(keys);
      });

      const run = first.drain();
      let shutdown: Promise<string | null> | undefined;
      try {
        const staleKey = await staged.wait(run);
        const original = await f.job();
        expect(original).toMatchObject({ status: "running", attempts: 1 });
        expect(f.storage.objects.has(staleKey)).toBe(true);
        if (fault === "an aborted upload") {
          shutdown = first.shutdown();
        } else {
          first.stop();
          blockedKey = staleKey;
          await f.db.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [original.id]);
        }
        staged.resume();
        await run;
        if (shutdown) expect(await shutdown).toBe(original.id);
        expect(await f.clip()).toEqual({ status: "queued", storage_key: null });
        expect(f.storage.objects.has(staleKey)).toBe(true);

        await f.replacement.drain();
        if (blockedKey) {
          expect(f.storage.objects.has(staleKey)).toBe(true);
          blockedKey = undefined;
          await f.db.query("UPDATE processing_output_cleanup SET run_after = now() WHERE storage_key = $1", [staleKey]);
          await f.replacement.drain();
        }
        const clip = await f.clip();
        expect(clip.status).toBe("ready");
        expect([...f.storage.objects.keys()].sort()).toEqual([f.source, clip.storage_key].sort());
        if (fault === "a lost claim with a failed delete") expect(failedDeletes).toBe(2);
        expect(await f.db.query("SELECT storage_key FROM processing_output_cleanup"))
          .toEqual([{ storage_key: staleKey }]);
      } finally {
        staged.resume();
        await Promise.allSettled([run, shutdown]);
      }
    }),
  );
});
