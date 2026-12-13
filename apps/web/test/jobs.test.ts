import { expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
import { FakeStorage, setup } from "./harness";

it("fails an expired job at its attempt limit and claims the next expired job below the limit", async () => {
  const storage = new FakeStorage();
  const { db, recordingId } = await setup(storage);
  try {
    await db.query("UPDATE recordings SET processing = 'processing', transcript = 'processing' WHERE id = $1", [recordingId]);
    await db.query(
      `INSERT INTO jobs (id, type, recording_id, status, attempts, locked_until, created_at) VALUES
       ('exhausted', 'process_recording', $1, 'running', 2, now() - interval '1 minute', now() - interval '3 minutes'),
       ('retryable', 'transcribe_recording', $1, 'running', 1, now() - interval '1 minute', now() - interval '2 minutes')`,
      [recordingId],
    );

    const runner = new JobRunner(db, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", maxAttempts: 2 });
    const claim = () => (runner as unknown as { claim(): Promise<unknown> }).claim();
    expect(await claim()).toMatchObject({ id: "retryable", attempts: 2 });
    expect(await claim()).toBeNull();
    expect(await db.query(
      "SELECT id, status, attempts, error, finished_at IS NOT NULL AS finished, locked_until > now() AS locked FROM jobs ORDER BY id",
    )).toEqual([
      { id: "exhausted", status: "failed", attempts: 2, error: expect.stringMatching(/lock expired.*attempt limit/i), finished: true, locked: null },
      { id: "retryable", status: "running", attempts: 2, error: null, finished: false, locked: true },
    ]);
    expect(await db.query("SELECT processing, processing_error, transcript FROM recordings WHERE id = $1", [recordingId]))
      .toEqual([{ processing: "failed", processing_error: expect.stringMatching(/worker stopped/i), transcript: "processing" }]);
  } finally {
    await db.close();
  }
});

it.each(["purge_recording", "purge_raw"])("reclaims an expired %s job above the attempt limit", async (type) => {
  const storage = new FakeStorage();
  const { db, recordingId } = await setup(storage);
  try {
    await db.query(
      `INSERT INTO jobs (id, type, recording_id, status, attempts, locked_until)
       VALUES ('purge', $1, $2, 'running', 4, now() - interval '1 minute')`,
      [type, recordingId],
    );
    const runner = new JobRunner(db, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", maxAttempts: 3 });
    expect(await (runner as unknown as { claim(): Promise<unknown> }).claim())
      .toMatchObject({ id: "purge", type, attempts: 5 });
    expect(await db.query("SELECT status, locked_until > now() AS locked, finished_at FROM jobs WHERE id = 'purge'"))
      .toEqual([{ status: "running", locked: true, finished_at: null }]);
  } finally {
    await db.close();
  }
});

it("renews a live purge job's claim so a second worker cannot take it", async () => {
  const storage = new FakeStorage();
  const { db, recordingId } = await setup(storage);
  let signalEntered!: () => void;
  let release!: (count: number) => void;
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  const blocked = new Promise<number>((resolve) => { release = resolve; });
  vi.spyOn(storage, "deletePrefix").mockImplementation(() => {
    signalEntered();
    return blocked;
  });
  let work: Promise<void> | undefined;
  try {
    await db.query(
      `INSERT INTO jobs (id, type, recording_id, status, attempts, created_at)
       VALUES ('purge', 'purge_recording', $1, 'queued', 2, now() - interval '1 hour')`,
      [recordingId],
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const opts = { ffmpeg: "ffmpeg", ffprobe: "ffprobe", lockMs: 3000, maxAttempts: 3 };
    const runner = new JobRunner(db, storage, opts);
    work = runner.drain();
    await Promise.race([entered, work]);
    expect(storage.deletePrefix).toHaveBeenCalledTimes(1);
    await db.query("UPDATE jobs SET locked_until = now() - interval '1 minute' WHERE id = 'purge'");
    vi.advanceTimersByTime(1000);
    const peer = new JobRunner(db, storage, opts);
    expect(await db.query("SELECT status, attempts, locked_until > now() AS locked FROM jobs WHERE id = 'purge'"))
      .toEqual([{ status: "running", attempts: 3, locked: true }]);
    expect(await (peer as unknown as { claim(): Promise<unknown> }).claim()).toBeNull();
  } finally {
    release(0);
    try {
      await work;
    } finally {
      vi.useRealTimers();
      await db.close();
    }
  }
});
