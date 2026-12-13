import { expect, it, vi } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { FakeMediaRecorder, FakeTransport, fakeStream } from "./fakes.js";

it("removes an empty local track and releases the lock when MediaRecorder start fails", async () => {
  const store = new MemoryChunkStore(); const queue = new UploadQueue({ store, transport: new FakeTransport() });
  let released = false;
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name: string, fn: () => Promise<void>) => fn().then(() => { released = true; }) } } });
  class Broken extends FakeMediaRecorder { start() { throw new Error("start failed"); } }
  try {
    const rec = new TrackRecorder({ sessionId: "s", trackId: "t", kind: "video", stream: fakeStream, store, queue, MediaRecorder: Broken as unknown as typeof MediaRecorder });
    await expect(rec.start()).rejects.toThrow("start failed");
    await Promise.resolve(); await Promise.resolve();
    expect(await store.getTrack("s", "t")).toBeUndefined();
    expect(released).toBe(true);
  } finally { if (savedNavigator) Object.defineProperty(globalThis, "navigator", savedNavigator); else Reflect.deleteProperty(globalThis, "navigator"); queue.close(); }
});

it("propagates a denied Web Lock request so recorder startup can be retried", async () => {
  const store = new MemoryChunkStore();
  const queue = new UploadQueue({ store, transport: new FakeTransport() });
  const denied = new DOMException("Lock denied", "NotAllowedError");
  const refusal = Promise.reject(denied);
  // Observe the fake platform rejection separately so the test measures the startup promise.
  void refusal.catch(() => {});
  const request = vi.fn((_name: string, hold: () => Promise<void>) => hold()).mockReturnValueOnce(refusal);
  vi.stubGlobal("navigator", { locks: { request } });
  vi.useFakeTimers();
  try {
    const recorder = new TrackRecorder({
      sessionId: "s", trackId: "t", kind: "audio", stream: fakeStream, store, queue,
      MediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
    });
    const result = vi.fn();
    void recorder.start().then(() => result("started"), result);
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toHaveBeenCalledWith(denied);
    expect(await store.listTracks()).toEqual([]);
    await recorder.start();
    expect(recorder.state).toBe("recording");
    await recorder.stop();
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    queue.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
