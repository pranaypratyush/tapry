import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { indexedDB } from "fake-indexeddb";
import { IndexedDBChunkStore } from "../src/store/indexeddb.js";
import { TrackRecorder } from "../src/track-recorder.js";
import { UploadQueue } from "../src/upload-queue.js";
import { asMediaRecorder, FakeMediaRecorder, FakeTransport, fakeStream, flush } from "./fakes.js";

const SIZE = 75 * 1024 * 1024;
const CAP = 64 * 1024 * 1024;
const digest = (parts: ArrayBuffer[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(new Uint8Array(part));
  return hash.digest("hex");
};

describe("oversized recorder events", () => {
  it("persists, resumes and uploads byte-exact slices before completion", async () => {
    const store = await IndexedDBChunkStore.open(`oversize-${Math.random()}`, indexedDB);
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
    expect(chunks.map(c => c.seq)).toEqual([0, 1]);
    expect(chunks.every(c => c.bytes <= CAP)).toBe(true);
    expect(chunks[0]!.startTs).toBe(1000);
    expect(chunks[0]!.endTs).toBe(chunks[1]!.startTs);
    expect(chunks[1]!.endTs).toBe(now);
    expect(info.lastSeq).toBe(1);
    const transport = new FakeTransport();
    const resumed = new UploadQueue({ store, transport });
    await resumed.resume();
    await resumed.drain();
    const uploaded = [...transport.uploaded.values()].sort((a, b) => a.seq - b.seq);
    expect(digest(uploaded.map(c => c.data))).toBe(digest([bytes.buffer]));
    expect(transport.completed).toHaveLength(1);
    expect(transport.completed[0]!.lastSeq).toBe(1);
    resumed.close(); store.close();
  }, 30_000);

  it("atomically migrates a legacy oversized final chunk on resume", async () => {
    const store = await IndexedDBChunkStore.open(`legacy-${Math.random()}`, indexedDB);
    const data = new Uint8Array(SIZE); data[0] = 17; data[SIZE - 1] = 91;
    await store.putTrack({ sessionId: "s", trackId: "legacy", kind: "video", mimeType: "video/webm", startedAt: 0, stoppedAt: 25000, lastSeq: 0 });
    await store.putChunk({ sessionId: "s", trackId: "legacy", seq: 0, startTs: 0, endTs: 25000, bytes: SIZE }, data.buffer);
    const transport = new FakeTransport(); const queue = new UploadQueue({ store, transport });
    await queue.resume(); await queue.drain();
    const uploaded = [...transport.uploaded.values()].sort((a, b) => a.seq - b.seq);
    expect(uploaded).toHaveLength(2);
    expect(uploaded.every(c => c.bytes <= CAP)).toBe(true);
    expect(digest(uploaded.map(c => c.data))).toBe(digest([data.buffer]));
    expect(transport.completed[0]!.lastSeq).toBe(1);
    queue.close(); store.close();
  }, 30_000);

  it("retains a chunk and stops retrying a 413, including online retries", async () => {
    const store = await IndexedDBChunkStore.open(`refused-${Math.random()}`, indexedDB);
    const meta = { sessionId: "s", trackId: "t", seq: 0, startTs: 0, endTs: 1, bytes: 1 };
    await store.putTrack({ sessionId: "s", trackId: "t", kind: "video", mimeType: "video/webm", startedAt: 0, stoppedAt: 1, lastSeq: 0 });
    await store.putChunk(meta, new Uint8Array([7]).buffer);
    const transport = new FakeTransport(); transport.failAll = true; transport.failWith = Object.assign(new Error("too large"), { status: 413 });
    const queue = new UploadQueue({ store, transport, retryBaseMs: 1 });
    await queue.resume(); await flush(); queue.retryNow(); await flush();
    expect(transport.uploadCalls).toBe(1);
    expect(queue.progress().lastError).toMatchObject({ status: 413 });
    expect(queue.progress().pendingChunks).toBe(1);
    expect(await store.getChunk("s", "t", 0)).toBeDefined();
    expect(transport.completed).toHaveLength(0);
    queue.close(); store.close();
  });
});
