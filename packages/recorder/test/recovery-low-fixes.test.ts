import { expect, it, vi } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackGoneError } from "../src/types.js";
import { UploadQueue } from "../src/upload-queue.js";
import { FakeTransport, flush } from "./fakes.js";

it("releases volatile capacity when an in-flight track is deleted", async () => {
  const store = new MemoryChunkStore(); const transport = new FakeTransport();
  transport.failAll = true; transport.failWith = new TrackGoneError("deleted");
  const queue = new UploadQueue({ store, transport, volatileBudgetBytes: 10 });
  const meta = { sessionId: "s", trackId: "old", seq: 0, startTs: 0, endTs: 1, bytes: 10 };
  expect(queue.reserveCapture(10, "video")).toBe("full");
  queue.enqueue(meta, new Uint8Array(10).buffer, 10, "video");
  await flush();
  expect(queue.reserveCapture(1, "video")).toBe("ok");
  queue.close();
});

it("does not repeat unsafe recovery automatically without browser locks", async () => {
  vi.stubGlobal("window", {}); vi.stubGlobal("navigator", {});
  const store = new MemoryChunkStore();
  await store.putTrack({ sessionId: "s", trackId: "t", kind: "audio", mimeType: "audio/webm", startedAt: 0 });
  store.putTrack = async () => { throw new Error("quota"); };
  const calls = vi.spyOn(store, "listTracks");
  const queue = new UploadQueue({ store, transport: new FakeTransport(), retryBaseMs: 5 });
  await queue.resume({ allowUnsafeRecovery: true });
  await flush();
  expect(calls).toHaveBeenCalledTimes(1);
  expect(queue.progress().idle).toBe(false);
  queue.close(); vi.unstubAllGlobals();
});
