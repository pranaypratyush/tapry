import { expect, it } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { FakeMediaRecorder, FakeTransport, fakeStream, text } from "./fakes.js";

async function bounded<T>(promise: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("start did not settle")), 80); })]); }
  finally { clearTimeout(timer); }
}

for (const mode of ["no-start", "error-first", "stop-first"] as const) {
  it(`settles when the recorder reports ${mode}`, async () => {
    const store = new MemoryChunkStore(); const transport = new FakeTransport();
    const queue = new UploadQueue({ store, transport });
    let now = 1000;
    class NoStart extends FakeMediaRecorder {
      start() { this.state = "recording"; now += 4000; if (mode === "error-first") queueMicrotask(() => this.dispatchEvent(new Event("error")));
        if (mode === "stop-first") queueMicrotask(() => { this.state = "inactive"; this.dispatchEvent(new Event("stop")); }); }
    }
    const rec = new TrackRecorder({ sessionId: "s", trackId: mode, kind: "video", stream: fakeStream, store, queue,
      now: () => now, MediaRecorder: NoStart as unknown as typeof MediaRecorder, stallMs: 0, startTimeoutMs: 10 });
    if (mode === "no-start") {
      await bounded(rec.start()); expect(rec.state).toBe("recording");
      expect((await store.getTrack("s", mode))!.startedAt).toBe(5000);
      await rec.stop(); await queue.drain();
    } else {
      await expect(bounded(rec.start())).rejects.not.toThrow("start did not settle");
      expect(await store.getTrack("s", mode)).toBeUndefined();
      expect(transport.completed).toHaveLength(0);
    }
    queue.close();
  });
}

it("uploads and completes data flushed before the recorder reports start", async () => {
  const store = new MemoryChunkStore();
  const transport = new FakeTransport();
  const queue = new UploadQueue({ store, transport });
  let now = 1000;
  class StopsBeforeStart extends FakeMediaRecorder {
    start() {
      this.state = "recording";
      queueMicrotask(() => {
        now = 1200;
        this.emit("flushed bytes");
        this.state = "inactive";
        this.dispatchEvent(new Event("stop"));
      });
    }
  }
  const rec = new TrackRecorder({
    sessionId: "s", trackId: "t", kind: "video", stream: fakeStream, store, queue,
    now: () => now, MediaRecorder: StopsBeforeStart as unknown as typeof MediaRecorder, stallMs: 0,
  });
  try {
    await expect(bounded(rec.start())).rejects.toThrow("stopped before starting");
    await bounded(queue.drain());
    expect(text(transport.uploaded.get("t/0")!.data)).toBe("flushed bytes");
    expect(transport.completed).toEqual([
      expect.objectContaining({ trackId: "t", lastSeq: 0, stoppedAt: 1200, interrupted: true }),
    ]);
    expect(await store.getTrack("s", "t")).toBeUndefined();
  } finally {
    queue.close();
  }
});

it("restarts an unexpected stop while the start timestamp is being persisted", async () => {
  const store = new MemoryChunkStore(); const original = store.putTrack.bind(store);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let writes = 0; store.putTrack = async info => { if (++writes === 2) await gate; await original(info); };
  const queue = new UploadQueue({ store, transport: new FakeTransport() }); let unexpected = 0;
  const rec = new TrackRecorder({ sessionId: "s", trackId: "t", kind: "video", stream: fakeStream, store, queue,
    MediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder, stallMs: 0, onUnexpectedStop: () => { unexpected++; } });
  const start = rec.start(); await new Promise(resolve => setTimeout(resolve, 0));
  const mr = FakeMediaRecorder.instances.at(-1)!; mr.state = "inactive"; mr.dispatchEvent(new Event("stop"));
  release(); await bounded(start); await new Promise(resolve => setTimeout(resolve, 0));
  expect(unexpected).toBe(1); expect(rec.state).toBe("stopped"); queue.close();
});
