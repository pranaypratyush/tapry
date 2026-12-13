import { expect, it, vi } from "vitest";
import { JobRunner } from "../src/server/jobs";
import type { Db } from "../src/server/db";
import type { Storage } from "../src/server/storage";

it("waits for the running job to clean up before releasing it for retry", async () => {
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => { queries.push(sql); return sql.includes("RETURNING id") ? [{ id: "job" }] : []; });
  const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
  const runner = new JobRunner(db, {} as Storage, { ffmpeg: "unused", ffprobe: "unused" });
  const internal = runner as unknown as { claim: () => Promise<unknown>; process: () => Promise<void> };
  let release!: () => void;
  const running = new Promise<void>((resolve) => { release = resolve; });
  internal.claim = vi.fn().mockResolvedValueOnce({ id: "job_1", type: "process_recording", recording_id: "rec_1", attempts: 1 });
  internal.process = vi.fn(() => running);
  const drain = runner.drain();
  await vi.waitFor(() => expect(internal.process).toHaveBeenCalled());
  const shutdown = runner.shutdown();
  await Promise.resolve();
  expect(queries.some((sql) => sql.includes("UPDATE jobs SET status = 'queued'"))).toBe(false);
  release();
  await drain;
  await expect(shutdown).resolves.toBe("job_1");
  expect(queries.find((sql) => sql.includes("UPDATE jobs SET status = 'queued'"))).toContain("attempts = GREATEST(attempts - 1, 0)");
});

it("bounds shutdown when a job cannot clean up and leaves its lock for retry", async () => {
  vi.useFakeTimers();
  try {
    const queries: string[] = [];
    const query = vi.fn(async (sql: string) => { queries.push(sql); return sql.includes("RETURNING id") ? [{ id: "job" }] : []; });
    const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
    const runner = new JobRunner(db, {} as Storage, { ffmpeg: "unused", ffprobe: "unused" });
    const internal = runner as unknown as { claim: () => Promise<unknown>; process: () => Promise<void> };
    let release!: () => void;
    internal.claim = vi.fn().mockResolvedValueOnce({ id: "job_2", type: "process_recording", recording_id: "rec_2", attempts: 1 });
    internal.process = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const drain = runner.drain();
    await Promise.resolve();
    const shutdown = runner.shutdown();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(shutdown).resolves.toBeNull();
    expect(queries.some((sql) => sql.includes("UPDATE jobs SET status = 'queued'"))).toBe(false);
    expect(queries.some((sql) => sql.includes("attempts = GREATEST(attempts - 1, 0)"))).toBe(false);
    release();
    await drain;
  } finally {
    vi.useRealTimers();
  }
});

it("returns a claim that finishes while shutdown is starting without consuming an attempt", async () => {
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => { queries.push(sql); return sql.includes("RETURNING id") ? [{ id: "job" }] : []; });
  const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
  const runner = new JobRunner(db, {} as Storage, { ffmpeg: "unused", ffprobe: "unused" });
  const internal = runner as unknown as { claim: () => Promise<unknown>; process: () => Promise<void> };
  let claimed!: (job: unknown) => void;
  internal.claim = vi.fn(() => new Promise((resolve) => { claimed = resolve; }));
  internal.process = vi.fn(async () => {});
  const drain = runner.drain();
  const shutdown = runner.shutdown();
  claimed({ id: "job_3", type: "process_recording", recording_id: "rec_3", attempts: 1 });
  await drain;
  await expect(shutdown).resolves.toBe("job_3");
  expect(internal.process).not.toHaveBeenCalled();
  expect(queries.find((sql) => sql.includes("UPDATE jobs SET status = 'queued'"))).toContain("attempts = GREATEST(attempts - 1, 0)");
});
