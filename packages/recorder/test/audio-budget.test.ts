import { expect, it } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { asMediaRecorder, FakeMediaRecorder, FakeTransport, fakeStream, flush, text } from "./fakes.js";

it("protects audio from video backlog while bounding each volatile budget and draining both", async () => {
  const store = new MemoryChunkStore();
  store.putChunk = async () => { throw new Error("quota exceeded"); };
  const transport = new FakeTransport(); transport.failAll = true;
  const queue = new UploadQueue({ store, transport, volatileBudgetBytes: 10, retryBaseMs: 60_000 });
  const make = (kind: "audio" | "video") => new TrackRecorder({ sessionId: "s", trackId: kind, kind,
    stream: fakeStream, store, queue, MediaRecorder: asMediaRecorder, stallMs: 0 });
  const video = make("video"), audio = make("audio");
  await video.start(); const videoMR = FakeMediaRecorder.instances.at(-1)!;
  await audio.start(); const audioMR = FakeMediaRecorder.instances.at(-1)!;
  videoMR.emit("1234567890");
  expect(videoMR.state).toBe("inactive");
  audioMR.emit("a");
  expect(audioMR.state).toBe("recording");
  audioMR.emit("bcdefghij");
  expect(audioMR.state).toBe("inactive");
  await Promise.all([video.stop(), audio.stop()]); await flush();
  transport.failAll = false; queue.retryNow(); await queue.drain();
  expect(text(transport.uploaded.get("video/0")!.data)).toBe("1234567890");
  expect(text(transport.uploaded.get("audio/0")!.data)).toBe("a");
  expect(text(transport.uploaded.get("audio/1")!.data)).toBe("bcdefghij");
  expect(transport.completed).toHaveLength(2); queue.close();
});
