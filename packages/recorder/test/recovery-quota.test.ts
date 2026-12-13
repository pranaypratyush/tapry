import { expect, it } from "vitest";
import { MemoryChunkStore } from "../src/store/memory.js";
import { UploadQueue } from "../src/upload-queue.js";
import { FakeTransport, flush } from "./fakes.js";

it("keeps scanning and retries a quota-failed interrupted track without reload", async () => {
  const store = new MemoryChunkStore();
  for (const trackId of ["first", "second"]) {
    await store.putTrack({ sessionId: "s", trackId, kind: "video", mimeType: "video/webm", startedAt: 0 });
    await store.putChunk({ sessionId: "s", trackId, seq: 0, startTs: 0, endTs: 10, bytes: 1 }, new Uint8Array([1]).buffer);
  }
  const put = store.putTrack.bind(store); let fail = true;
  store.putTrack = async info => { if (info.trackId === "first" && fail) { fail = false; throw new Error("quota"); } await put(info); };
  const transport = new FakeTransport(); const queue = new UploadQueue({ store, transport, retryBaseMs: 30 });
  await queue.resume();
  expect(queue.progress().lastError).toMatchObject({ message: "quota" });
  expect(queue.progress().idle).toBe(false);
  await flush();
  await queue.drain();
  expect(transport.completed.map(t => t.trackId).sort()).toEqual(["first", "second"]);
  expect(await store.listTracks()).toEqual([]);
  queue.close();
});
