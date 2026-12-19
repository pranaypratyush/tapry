import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { zipDownloadBody } from "../src/server/zip-stream";

const minute = 60_000;

function download() {
  const request = new AbortController();
  const stopReads = new AbortController();
  const signal = AbortSignal.any([request.signal, stopReads.signal]);
  const release = vi.fn(async () => {});
  const renew = vi.fn(async (_remainingMs: number) => true);
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const zip = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
  const reader = zipDownloadBody(zip, signal, stopReads, release, renew, performance.now()).getReader();
  const byte = async () => {
    source.enqueue(new Uint8Array([1]));
    expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([1]) });
  };
  return { byte, reader, release, renew, signal, source };
}

describe("ZIP lease clock", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }));
  afterEach(() => vi.useRealTimers());

  it("renews during byte progress and stops renewing when writes stop", async () => {
    const { byte, reader, renew } = download();
    try {
      for (let elapsed = 0; elapsed < 18; elapsed += 1) {
        await byte();
        await vi.advanceTimersByTimeAsync(minute);
      }
      expect(renew.mock.calls.length).toBeGreaterThan(0);
      expect(renew.mock.calls.length).toBeLessThan(18);
      await vi.advanceTimersByTimeAsync(3 * minute);
      const renewals = renew.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3 * minute);
      expect(renew).toHaveBeenCalledTimes(renewals);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  it("cuts a stalled ZIP after 15 minutes without a written byte", async () => {
    const { byte, reader, release, signal } = download();
    try {
      await byte();
      await vi.advanceTimersByTimeAsync(14.5 * minute);
      await byte();
      await vi.advanceTimersByTimeAsync(15 * minute - 1);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.reason).toHaveProperty("message", "ZIP download stalled");
      await expect(reader.read()).rejects.toThrow("ZIP download stalled");
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  it("cuts an actively streamed ZIP at 24 hours", async () => {
    const { byte, reader, release, signal } = download();
    try {
      for (let elapsed = 0; elapsed < 24 * 60; elapsed += 5) {
        await byte();
        await vi.advanceTimersByTimeAsync(elapsed === 24 * 60 - 5 ? 5 * minute - 1 : 5 * minute);
      }
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.reason).toHaveProperty("message", "ZIP download exceeded 24 hours");
      await expect(reader.read()).rejects.toThrow("ZIP download exceeded 24 hours");
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });

  it("releases once and fails the response when the source errors", async () => {
    const { reader, release, renew, source } = download();
    source.error(new Error("S3 read failed"));
    await expect(reader.read()).rejects.toThrow("S3 read failed");
    expect(release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * minute);
    expect(renew).not.toHaveBeenCalled();
  });
});
