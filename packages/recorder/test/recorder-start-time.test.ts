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

it("keeps rejoined audio and video on server time across a guest wall-clock jump", async () => {
  const { estimateClock, localNow } = await import("../../../apps/web/src/lib/client/clock.js");
  const { vi } = await import("vitest");
  let elapsed = 0;
  let server = 1_000_000;
  let wall = 1_800_000; // guest is 800 seconds ahead
  const steady = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const wallClock = vi.spyOn(Date, "now").mockImplementation(() => wall);
  const store = new MemoryChunkStore();
  const queue = new UploadQueue({ store, transport: new FakeTransport() });
  queue.close();
  try {
    async function pair(suffix: string) {
      const estimate = await estimateClock(async () => server, { samples: 1 });
      const now = () => Math.round(localNow() + estimate.offsetMs);
      const make = (kind: "audio" | "video") => new TrackRecorder({ sessionId: "s", trackId: `${kind}-${suffix}`, kind,
        stream: fakeStream, store, queue, now, MediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder, stallMs: 0 });
      const audio = make("audio"), video = make("video");
      await audio.start(); const audioMR = FakeMediaRecorder.instances.at(-1)!;
      await video.start(); const videoMR = FakeMediaRecorder.instances.at(-1)!;
      return { audio, video, audioMR, videoMR };
    }
    const first = await pair("before");
    elapsed = 1000; server += 1000; wall -= 60_000;
    first.audioMR.emit("a1"); first.videoMR.emit("v1");
    await Promise.all([first.audio.stop(), first.video.stop()]);
    elapsed = 2000; server += 1000; wall += 1000;
    const second = await pair("after");
    elapsed = 3000; server += 1000; wall += 1000;
    second.audioMR.emit("a2"); second.videoMR.emit("v2");
    await Promise.all([second.audio.stop(), second.video.stop()]);
    for (const kind of ["audio", "video"] as const) {
      const before = (await store.listChunks("s", `${kind}-before`))[0]!;
      const after = (await store.listChunks("s", `${kind}-after`))[0]!;
      expect([before.startTs, before.endTs, after.startTs, after.endTs]).toEqual([1_000_000, 1_001_000, 1_002_000, 1_003_000]);
      expect(before.endTs).toBeLessThan(after.startTs);
    }
  } finally {
    queue.close(); steady.mockRestore(); wallClock.mockRestore();
  }
});
