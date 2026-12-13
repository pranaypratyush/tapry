import { expect, it, vi } from "vitest";
import * as worker from "@tapry/worker";
import { JobRunner } from "../src/server/jobs";
import type { Db } from "../src/server/db";
import type { Storage } from "../src/server/storage";

it("cancels a stalled transfer and lets the next queued job run", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    let cancel = false;
    const queries: string[] = [];
    const cancelledAttempts: [string, number][] = [];
    const query: Db["query"] = async <T,>(sql: string, params?: unknown[]) => {
      queries.push(sql);
      if (sql.includes("FROM recordings r JOIN sessions")) return [{ id: params?.[0], session_id: "session", started_at: 0, stopped_at: 1, settings: {} }] as T[];
      if (sql.includes("SELECT cancel_requested")) return [{ cancel_requested: params?.[0] === "job_1" && cancel }] as T[];
      if (sql.includes("error = 'cancelled'") && sql.includes("WHERE id = $1 AND status = 'running' AND attempts = $2 RETURNING id")) {
        const [jobId, attempt] = params ?? [];
        if (jobId !== "job_1" || attempt !== 1 || cancelledAttempts.length > 0) return [];
        cancelledAttempts.push([jobId, attempt]);
        return [{ id: jobId }] as T[];
      }
      return [];
    };
    const db: Db = {
      query,
      async transaction(fn) { return fn({ query }); },
      async close() {},
    };
    let entered = false;
    let nextRan = false;
    const runner = new JobRunner(db, {} as Storage, { ffmpeg: "unused", ffprobe: "unused" });
    const internal = runner as unknown as { claim: () => Promise<unknown>; startProcessing: () => Promise<unknown>; processRecording: (rec: { id: string }) => Promise<void>; recaps: () => Promise<void>; expire: () => Promise<void> };
    internal.startProcessing = vi.fn(async () => ({ started_at: "2026-01-01T00:00:00Z", media_version: 1, tracks: [], masks: [], changes: [], chunks: new Map() }));
    internal.claim = vi.fn()
      .mockResolvedValueOnce({ id: "job_1", type: "process_recording", recording_id: "rec_1", attempts: 1 })
      .mockResolvedValueOnce({ id: "job_2", type: "process_recording", recording_id: "rec_2", attempts: 1 })
      .mockResolvedValue(null);
    internal.processRecording = vi.fn(async (rec) => {
      if (rec.id === "rec_2") { nextRan = true; return; }
      entered = true;
      const signal = (worker as unknown as { currentCancelSignal: () => AbortSignal }).currentCancelSignal();
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) reject(new Error("aborted"));
        else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    internal.recaps = vi.fn(async () => {});
    internal.expire = vi.fn(async () => {});
    const drain = runner.drain();
    await vi.waitFor(() => expect(entered).toBe(true));
    cancel = true;
    vi.advanceTimersByTime(3000);
    await drain;
    expect(queries.some((sql) => sql.includes("error = 'cancelled'"))).toBe(true);
    expect(nextRan).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(cancelledAttempts).toEqual([["job_1", 1]]);
  } finally { vi.useRealTimers(); }
});
