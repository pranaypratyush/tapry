import { expect, it } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { asMediaRecorder, FakeMediaRecorder, FakeTransport, fakeStream, flush, text } from "./fakes.js";

it("stops capture at its volatile budget and drains quota-failed chunks after reconnect", async () => {
  const store = new MemoryChunkStore();
  store.putChunk = async () => { throw new Error("quota exceeded"); };
  const transport = new FakeTransport(); transport.failAll = true;
  const queue = new UploadQueue({ store, transport, volatileBudgetBytes: 10, retryBaseMs: 60_000 });
  const errors: unknown[] = [];
  const recorder = new TrackRecorder({ sessionId: "s", trackId: "t", kind: "video", stream: fakeStream,
    store, queue, MediaRecorder: asMediaRecorder, stallMs: 0, onError: e => errors.push(e) });
  await recorder.start();
  const mr = FakeMediaRecorder.instances.at(-1)!;
  mr.emit("123456"); mr.emit("abcdef");
  const info = await recorder.stop();
  expect(info.lastSeq).toBe(1);
  expect(mr.state).toBe("inactive");
  expect(errors.some(e => String(e).includes("could not save or upload"))).toBe(true);
  await flush();
  expect(queue.progress().pendingChunks).toBe(2);
  transport.failAll = false; queue.retryNow(); await queue.drain();
  expect(text(transport.uploaded.get("t/0")!.data)).toBe("123456");
  expect(text(transport.uploaded.get("t/1")!.data)).toBe("abcdef");
  expect(transport.completed).toHaveLength(1);
  queue.close();
});
