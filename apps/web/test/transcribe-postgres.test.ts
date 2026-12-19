import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
import { FakeStorage, setup } from "./harness";

const url = process.env.TAPRY_DISPOSABLE_PG_URL;

it.skipIf(!url)("kills stalled transcription, requeues the attempt, and publishes on retry", async () => {
  const admin = new pg.Client({ connectionString: url });
  const name = `transcribe_deadline_${randomUUID().replaceAll("-", "")}`;
  const fixtureUrl = new URL(url!);
  fixtureUrl.pathname = `/${name}`;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      await verifyRetry(fixtureUrl.toString());
    } finally {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
});

async function verifyRetry(dbUrl: string) {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-job-test-"));
  const marker = join(dir, "pid");
  const proceed = join(dir, "proceed");
  const ffmpeg = join(dir, "convert");
  const whisper = join(dir, "whisper");
  const storage = new FakeStorage();
  const { db, recordingId } = await setup(storage, { dbUrl });
  const opts = { ffmpeg, ffprobe: "ffprobe", whisper: { whisper, model: "test" } };
  const runner = new JobRunner(db, storage, opts);
  let work: Promise<void> | undefined;
  let pid: number | undefined;
  try {
    const script = (body: string) => `#!${process.execPath}\nconst fs = require("node:fs");\n${body}\n`;
    await writeFile(ffmpeg, script("fs.copyFileSync(process.argv[process.argv.indexOf('-i') + 1], process.argv.at(-1));"), { mode: 0o700 });
    await writeFile(whisper, script(`
      if (fs.existsSync(${JSON.stringify(proceed)})) {
        fs.writeFileSync(process.argv[process.argv.indexOf("-of") + 1] + ".json",
          JSON.stringify({ result: { language: "en" }, transcription: [{ offsets: { from: 0, to: 500 }, text: "Sample speech." }] }));
      } else {
        fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
        setInterval(() => {}, 1000);
      }
    `), { mode: 0o700 });
    storage.put("audio", "fixture");
    await db.query("UPDATE recordings SET processing = 'ready', stopped_at = started_at + 60000, processed_at = now() WHERE id = $1", [recordingId]);
    await db.query(`INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes, duration_ms)
                    VALUES ('audio-out', $1, 'audio', 'Sam - audio.wav', 'audio/wav', 'audio', 7, 30000)`, [recordingId]);
    await db.query("INSERT INTO jobs (id, type, recording_id) VALUES ('transcribe', 'transcribe_recording', $1)", [recordingId]);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    work = runner.drain();
    for (let i = 0; i < 100 && !pid; i++) {
      const value = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      pid = Number(value);
      if (!pid) await sleep(20);
    }
    expect(pid).toBeGreaterThan(0);
    // The stored track is 30 seconds, although the recording lasted 60 seconds.
    await vi.advanceTimersByTimeAsync(540_000);
    await Promise.race([work, sleep(1500, undefined, { ref: false }).then(() => {
      throw new Error("transcription job did not settle at the audio track deadline");
    })]);
    vi.useRealTimers();
    expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/);
    await expect(db.query(`SELECT status, attempts, error, run_after > now() AS delayed FROM jobs WHERE id = 'transcribe'`))
      .resolves.toEqual([{ status: "queued", attempts: 1, error: expect.stringContaining("timed out after 540000 ms"), delayed: true }]);
    await expect(db.query("SELECT transcript, progress FROM recordings WHERE id = $1", [recordingId]))
      .resolves.toEqual([{ transcript: "queued", progress: null }]);
    await expect(db.query("SELECT count(*) AS count FROM outputs WHERE recording_id = $1 AND kind = 'transcript'", [recordingId]))
      .resolves.toEqual([{ count: 0 }]);

    await writeFile(proceed, "");
    await db.query("UPDATE jobs SET run_after = now() WHERE id = 'transcribe'");
    await runner.drain();
    await expect(db.query("SELECT status, attempts FROM jobs WHERE id = 'transcribe'")).resolves.toEqual([{ status: "done", attempts: 2 }]);
    await expect(db.query("SELECT transcript, progress FROM recordings WHERE id = $1", [recordingId]))
      .resolves.toEqual([{ transcript: "ready", progress: null }]);
    const [text] = await db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE recording_id = $1 AND file_name = 'Transcript.txt'", [recordingId]);
    expect(storage.objects.get(text!.storage_key)?.data.toString()).toContain("Sam: Sample speech.");
  } finally {
    vi.useRealTimers();
    if (work) await runner.shutdown();
    await work;
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}
