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
    expect(queries.some((sql) => sql.includes("attempts = GREATEST(attempts - 1, 0)") && sql.includes("attempts = $2"))).toBe(true);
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


it("does not reset recording state if the job finished before release", async () => {
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => { queries.push(sql); return []; });
  const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
  const runner = new JobRunner(db, {} as Storage, { ffmpeg: "unused", ffprobe: "unused" });
  const internal = runner as unknown as { claim: () => Promise<unknown>; process: () => Promise<void> };
  let release!: () => void;
  internal.claim = vi.fn().mockResolvedValueOnce({ id: "job_4", type: "process_recording", recording_id: "rec_4", attempts: 1 });
  internal.process = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
  const drain = runner.drain();
  await vi.waitFor(() => expect(internal.process).toHaveBeenCalled());
  const shutdown = runner.shutdown();
  release();
  await drain;
  await expect(shutdown).resolves.toBeNull();
  expect(queries.some((sql) => sql.includes("UPDATE recordings SET processing"))).toBe(false);
});

it("forwards shutdown cancellation to actual processing and does not mark it failed", async () => {
  const { throwIfCancelled } = await import("@tapry/worker");
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => {
    queries.push(sql);
    if (sql.includes("FROM recordings r JOIN sessions")) return [{ id: "rec_5", session_id: "session_5", started_at: 0, stopped_at: 1, settings: {} }];
    if (sql.includes("SELECT cancel_requested")) return [{ cancel_requested: false }];
    if (sql.includes("RETURNING id")) return [{ id: "job_5" }];
    return [];
  });
  const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
  const runner = new JobRunner(db, {} as Storage, { ffmpeg: "unused", ffprobe: "unused" });
  const internal = runner as unknown as { claim: () => Promise<unknown>; startProcessing: () => Promise<unknown>; processRecording: () => Promise<void> };
  let release!: () => void;
  let cancelled = false;
  internal.claim = vi.fn().mockResolvedValueOnce({ id: "job_5", type: "process_recording", recording_id: "rec_5", attempts: 1 });
  internal.startProcessing = vi.fn(async () => ({ started_at: "2026-01-01T00:00:00Z", media_version: 1, tracks: [], masks: [], changes: [], chunks: new Map() }));
  internal.processRecording = vi.fn(async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    try { throwIfCancelled(); } catch (err) { cancelled = err instanceof Error && err.message === "Stopped before it finished"; throw err; }
  });
  const drain = runner.drain();
  await vi.waitFor(() => expect(internal.processRecording).toHaveBeenCalled());
  const shutdown = runner.shutdown();
  release();
  await drain;
  await expect(shutdown).resolves.toBe("job_5");
  expect(cancelled).toBe(true);
  expect(queries.some((sql) => sql.includes("status = 'failed'"))).toBe(false);
});

it("does not mark a clip job failed when shutdown interrupts its download", async () => {
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => {
    queries.push(sql);
    if (sql.startsWith("SELECT id, session_id FROM recordings")) return [{ id: "rec_6", session_id: "session_6" }];
    if (sql.startsWith("SELECT id, start_ms")) return [{ id: "clip_6", start_ms: 0, end_ms: 100, title: "x", shape: "wide", captions: false }];
    if (sql.startsWith("SELECT storage_key, file_name FROM outputs")) return [{ storage_key: "source", file_name: "combined.mp4" }];
    if (sql.includes("RETURNING id")) return [{ id: "job_6" }];
    return [];
  });
  const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
  let fail!: () => void;
  const storage = { downloadTo: vi.fn(() => new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("interrupted")); })) } as unknown as Storage;
  const runner = new JobRunner(db, storage, { ffmpeg: "unused", ffprobe: "unused" });
  const internal = runner as unknown as { claim: () => Promise<unknown> };
  internal.claim = vi.fn().mockResolvedValueOnce({ id: "job_6", type: "clip_recording", recording_id: "rec_6", attempts: 1 });
  const drain = runner.drain();
  await vi.waitFor(() => expect(storage.downloadTo).toHaveBeenCalled());
  const shutdown = runner.shutdown();
  fail();
  await drain;
  await expect(shutdown).resolves.toBe("job_6");
  expect(queries.some((sql) => sql.includes("status = 'failed'"))).toBe(false);
});

it("does not mark notes failed when shutdown interrupts its download", async () => {
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => {
    queries.push(sql);
    if (sql.includes("r.transcript, r.transcribed_at")) return [{ id: "rec_7", session_id: "session_7", transcript: "ready", transcribed_at: null, number: null, studio: "x" }];
    if (sql.startsWith("SELECT storage_key, bytes FROM outputs")) return [{ storage_key: "source", bytes: "1" }];
    if (sql.includes("RETURNING id")) return [{ id: "job_7" }];
    return [];
  });
  const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
  let fail!: () => void;
  const storage = { downloadTo: vi.fn(() => new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("interrupted")); })) } as unknown as Storage;
  const runner = new JobRunner(db, storage, { ffmpeg: "unused", ffprobe: "unused", notesModels: { local: { where: "local", name: "test", generate: async () => "notes" }, outside: null } });
  const internal = runner as unknown as { claim: () => Promise<unknown> };
  internal.claim = vi.fn().mockResolvedValueOnce({ id: "job_7", type: "notes_recording", recording_id: "rec_7", attempts: 1 });
  const drain = runner.drain();
  await vi.waitFor(() => expect(storage.downloadTo).toHaveBeenCalled());
  const shutdown = runner.shutdown();
  fail();
  await drain;
  await expect(shutdown).resolves.toBe("job_7");
  expect(queries.some((sql) => sql.includes("notes = 'failed'"))).toBe(false);
});

it("does not publish completed output after cancellation during rendering", async () => {
  const { withCancel } = await import("@tapry/worker");
  const transaction = vi.fn(async () => ({ replaced: [], rerun: false }));
  const remove = vi.fn(async () => {});
  const runner = new JobRunner({ transaction } as unknown as Db, { delete: remove } as unknown as Storage, { ffmpeg: "unused", ffprobe: "unused" });
  const internal = runner as unknown as {
    render: () => Promise<{ outputs: unknown[]; skipped: unknown[]; filtersFailed: unknown[] }>;
    processRecording: (rec: unknown, work: string, job: unknown, render: unknown) => Promise<void>;
  };
  let complete!: () => void;
  internal.render = vi.fn(() => new Promise<{ outputs: unknown[]; skipped: unknown[]; filtersFailed: unknown[] }>((resolve) => { complete = () => resolve({ outputs: [{ key: "unpublished-key" }], skipped: [], filtersFailed: [] }); }));
  const controller = new AbortController();
  const pending = withCancel(controller.signal, () => internal.processRecording({ id: "rec_8", session_id: "session_8", settings: {} }, "unused", { id: "job_8" }, { started_at: "2026-01-01T00:00:00Z", media_version: 1, tracks: [], masks: [], changes: [], chunks: new Map() }));
  await vi.waitFor(() => expect(internal.render).toHaveBeenCalled());
  controller.abort();
  complete();
  await expect(pending).rejects.toThrow("Stopped before it finished");
  expect(transaction).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith(["unpublished-key"]);
});
