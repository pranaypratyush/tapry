import { expect, it, vi } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { asMediaRecorder, FakeMediaRecorder, FakeTransport, fakeStream, flush } from "./fakes.js";

it("does not automatically recover another tab's live track when browser locks are unavailable", async () => {
  vi.stubGlobal("window", {}); vi.stubGlobal("navigator", {});
  const store = new MemoryChunkStore();
  await store.putTrack({ sessionId: "s", trackId: "t", kind: "video", mimeType: "video/webm", startedAt: 0 });
  await store.putChunk({ sessionId: "s", trackId: "t", seq: 0, startTs: 0, endTs: 1, bytes: 1 }, new Uint8Array([1]).buffer);
  const transport = new FakeTransport(); const first = new UploadQueue({ store, transport }); const second = new UploadQueue({ store, transport });
  await expect(first.resume()).rejects.toThrow("requires browser locks");
  await expect(second.resume()).rejects.toThrow("requires browser locks");
  expect(transport.uploadCalls).toBe(0); expect(transport.completed).toHaveLength(0);
  expect(await store.getChunk("s", "t", 0)).toBeDefined();
  first.close(); second.close(); vi.unstubAllGlobals();
});

it("holds the track lock after stop until quota-failed data uploads", async () => {
  let released = false;
  vi.stubGlobal("navigator", { locks: { request: (_name: string, fn: () => Promise<void>) => fn().then(() => { released = true; }) } });
  const store = new MemoryChunkStore(); store.putChunk = async () => { throw new Error("quota"); };
  const transport = new FakeTransport(); transport.failAll = true;
  const queue = new UploadQueue({ store, transport, retryBaseMs: 60_000 });
  const recorder = new TrackRecorder({ sessionId: "s", trackId: "t", kind: "video", stream: fakeStream, store, queue, MediaRecorder: asMediaRecorder, stallMs: 0 });
  await recorder.start(); FakeMediaRecorder.instances.at(-1)!.emit("data"); await recorder.stop(); await flush();
  expect(released).toBe(false);
  transport.failAll = false; queue.retryNow(); await queue.drain(); await flush();
  expect(released).toBe(true); expect(transport.completed).toHaveLength(1);
  queue.close(); vi.unstubAllGlobals();
});
