import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Db } from "../src/server/db";
import type { Storage } from "../src/server/storage";

const injected = vi.hoisted(() => ({ makeTemporaryDirectory: vi.fn() }));
vi.mock("@tapry/worker", async (importOriginal) => ({ ...await importOriginal<object>(), makeTemporaryDirectory: injected.makeTemporaryDirectory }));
import { JobRunner } from "../src/server/jobs";

it("retries after scratch creation fails and clears both polling and lease timers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "enospc-test-"));
  vi.useFakeTimers();
  try {
    const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    injected.makeTemporaryDirectory.mockReset().mockRejectedValueOnce(full).mockResolvedValueOnce(dir);
    let status = "queued";
    let due = 0;
    let attempts = 0;
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM recordings r JOIN sessions")) return [{ id: "rec_1", session_id: "session_1", started_at: 0, stopped_at: 1, settings: {} }];
      if (sql.includes("SELECT cancel_requested")) return [{ cancel_requested: false }];
      if (sql.includes("UPDATE jobs SET status = 'queued'")) { status = "queued"; due = Date.now() + 30_000; return [{ id: "job_1" }]; }
      return [];
    });
    const db = { query, transaction: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) } as unknown as Db;
    const runner = new JobRunner(db, {} as Storage, { ffmpeg: "unused", ffprobe: "unused", lockMs: 1000 });
    const internal = runner as unknown as { claim: () => Promise<unknown>; startProcessing: () => Promise<unknown>; processRecording: () => Promise<void>; recaps: () => Promise<void>; expire: () => Promise<void> };
    internal.startProcessing = vi.fn(async () => ({ started_at: "2026-01-01T00:00:00Z", media_version: 1, tracks: [], masks: [], changes: [], chunks: new Map() }));
    internal.claim = vi.fn(async () => {
      if (status !== "queued" || Date.now() < due) return null;
      status = "running";
      return { id: "job_1", type: "process_recording", recording_id: "rec_1", attempts: ++attempts };
    });
    internal.processRecording = vi.fn(async () => { status = "done"; });
    internal.recaps = vi.fn(async () => {});
    internal.expire = vi.fn(async () => {});
    await runner.drain();
    expect(status).toBe("queued");
    expect(query.mock.calls.some(([sql]) => sql.includes("UPDATE jobs SET status = 'queued'"))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(query.mock.calls.some(([sql]) => sql.includes("UPDATE jobs SET locked_until"))).toBe(false);
    await runner.drain();
    expect(internal.processRecording).toHaveBeenCalledTimes(1);
    expect(status).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  }
});
