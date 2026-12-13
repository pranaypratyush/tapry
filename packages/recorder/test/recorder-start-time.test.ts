import { expect, it } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { FakeMediaRecorder, FakeTransport, fakeStream } from "./fakes.js";

it("uses the actual recorder start event after slow local writes for each track", async () => {
  const store = new MemoryChunkStore(); const putTrack = store.putTrack.bind(store);
  let now = 1000;
  store.putTrack = async info => { if (info.stoppedAt === undefined && !(await store.getTrack(info.sessionId, info.trackId))) now += info.kind === "audio" ? 5000 : 9000; await putTrack(info); };
  class EventRecorder extends FakeMediaRecorder { start(timeslice?: number) { super.start(timeslice);  } }
  const queue = new UploadQueue({ store, transport: new FakeTransport() }); queue.close();
  const make = (kind: "audio" | "video") => new TrackRecorder({ sessionId: "s", trackId: kind, kind, stream: fakeStream, store, queue,
    now: () => now, MediaRecorder: EventRecorder as unknown as typeof MediaRecorder, stallMs: 0 });
  const audio = make("audio"), video = make("video");
  await audio.start(); expect((await store.getTrack("s", "audio"))!.startedAt).toBe(6000);
  const audioMR = FakeMediaRecorder.instances.at(-1)!; now = 7000; audioMR.emit("a");
  await video.start(); expect((await store.getTrack("s", "video"))!.startedAt).toBe(16000);
  const videoMR = FakeMediaRecorder.instances.at(-1)!; now = 17000; videoMR.emit("v");
  await Promise.all([audio.stop(), video.stop()]);
  expect((await store.getChunk("s", "audio", 0))!.startTs).toBe(6000);
  expect((await store.getChunk("s", "video", 0))!.startTs).toBe(16000);
});
