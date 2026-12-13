import { expect, it } from "vitest";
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
