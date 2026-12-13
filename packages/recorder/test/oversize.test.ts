import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { indexedDB } from "fake-indexeddb";
import { IndexedDBChunkStore } from "../src/store/indexeddb.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { asMediaRecorder, FakeMediaRecorder, FakeTransport, fakeStream } from "./fakes.js";

const SIZE = 75 * 1024 * 1024;
const CAP = 64 * 1024 * 1024;
const digest = (parts: ArrayBuffer[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(new Uint8Array(part));
  return hash.digest("hex");
};

describe("oversized recorder events", () => {
  let store: IndexedDBChunkStore | undefined;
  let queue: UploadQueue | undefined;
  afterEach(() => {
    queue?.close();
    store?.close();
    queue = undefined;
    store = undefined;
  });
  it("persists, resumes and uploads byte-exact slices before completion", async () => {
    const name = `oversize-${Math.random()}`;
    store = await IndexedDBChunkStore.open(name, indexedDB);
    const offline = new UploadQueue({ store, transport: new FakeTransport() });
    offline.close();
    let now = 1000;
    const recorder = new TrackRecorder({ sessionId: "s", trackId: "t", kind: "video", stream: fakeStream,
      store, queue: offline, MediaRecorder: asMediaRecorder, now: () => now, stallMs: 0 });
    await recorder.start();
    const bytes = new Uint8Array(SIZE);
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) % 251;
    const event = new Event("dataavailable") as Event & { data: Blob };
    event.data = new Blob([bytes]);
    now += 25_000;
    FakeMediaRecorder.instances.at(-1)!.dispatchEvent(event);
    const info = await recorder.stop();
    const chunks = await store.listChunks("s", "t");
    expect(chunks.every(c => c.bytes <= CAP)).toBe(true);
    expect(chunks.map(c => c.seq)).toEqual([0, 1]);
    expect(chunks[0]!.startTs).toBe(1000);
    expect(chunks[0]!.endTs).toBe(chunks[1]!.startTs);
    expect(chunks[1]!.endTs).toBe(now);
    expect(info.lastSeq).toBe(1);
    store.close();
    store = await IndexedDBChunkStore.open(name, indexedDB);
    const transport = new FakeTransport();
    queue = new UploadQueue({ store, transport });
    await queue.resume();
    await queue.drain();
    const uploaded = [...transport.uploaded.values()].sort((a, b) => a.seq - b.seq);
    expect(digest(uploaded.map(c => c.data))).toBe(digest([bytes.buffer]));
    expect(transport.completed).toHaveLength(1);
    expect(transport.completed[0]!.lastSeq).toBe(1);
  }, 30_000);
});
