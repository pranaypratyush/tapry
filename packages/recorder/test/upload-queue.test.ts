import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpTransport } from "../src/http-transport.js";
import { MemoryChunkStore } from "../src/store/memory.js";
import { TrackGoneError, type ChunkMeta, type TrackInfo } from "../src/types.js";
import { isRefusal, UploadQueue, type UploadProgress } from "../src/upload-queue.js";
import { bytes, FakeTransport } from "./fakes.js";

const track: TrackInfo = { sessionId: "s1", trackId: "t1", kind: "audio", mimeType: "audio/webm", startedAt: 0 };

async function putChunks(store: MemoryChunkStore, n: number, trackId = "t1") {
  const metas: ChunkMeta[] = [];
  for (let seq = 0; seq < n; seq++) {
    const data = bytes(`chunk-${seq}`);
    const meta = { sessionId: "s1", trackId, seq, startTs: seq * 4000, endTs: (seq + 1) * 4000, bytes: data.byteLength };
    await store.putChunk(meta, data);
    metas.push(meta);
  }
  return metas;
}

describe("UploadQueue", () => {
  let store: MemoryChunkStore;
  let transport: FakeTransport;
  let queue: UploadQueue;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new MemoryChunkStore();
    transport = new FakeTransport();
    queue = new UploadQueue({ store, transport, random: () => 1 });
  });

  afterEach(() => {
    queue.close();
    vi.useRealTimers();
  });

  it("uploads queued chunks and then deletes them locally", async () => {
    await store.putTrack(track);
    for (const m of await putChunks(store, 3)) queue.enqueue(m);
    await queue.drain();

    expect([...transport.uploaded.keys()].sort()).toEqual(["t1/0", "t1/1", "t1/2"]);
    expect(transport.uploaded.get("t1/0")!.mimeType).toBe("audio/webm");
    expect(await store.listChunks("s1", "t1")).toEqual([]);
  });

  it("keeps a chunk locally while uploads fail, and retries with backoff", async () => {
    transport.failNext = 2;
    const [m] = await putChunks(store, 1);
    queue.enqueue(m!);

    await vi.advanceTimersByTimeAsync(0);
    expect(transport.uploadCalls).toBe(1);
    expect(await store.listChunks("s1", "t1")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(499);
    expect(transport.uploadCalls).toBe(1); // 500 ms backoff not elapsed
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.uploadCalls).toBe(2);
    expect(await store.listChunks("s1", "t1")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000); // second backoff doubles
    expect(transport.uploadCalls).toBe(3);
    await queue.drain();
    expect(await store.listChunks("s1", "t1")).toEqual([]);
    expect(transport.uploaded.has("t1/0")).toBe(true);
  });

  it.each([
    { hint: undefined, retryMaxMs: 750, attemptsAt: [0, 500, 1250, 2000] },
    { hint: "2", retryMaxMs: 5000, attemptsAt: [0, 2000] },
    { hint: "Thu, 01 Jan 1970 00:00:03 GMT", retryMaxMs: 5000, attemptsAt: [0, 3000] },
    { hint: "86400", retryMaxMs: 750, attemptsAt: [0, 750] },
    { hint: "Fri, 02 Jan 1970 00:00:00 GMT", retryMaxMs: 750, attemptsAt: [0, 750] },
  ])("uploads a quota-refused chunk when eligible (Retry-After: $hint)", async ({ hint, attemptsAt, retryMaxMs }) => {
    queue.close();
    vi.setSystemTime(0);
    const [meta] = await putChunks(store, 1);
    // Resolve the actual checksum without depending on native crypto scheduling under fake timers.
    const checksum = await crypto.subtle.digest("SHA-256", bytes("chunk-0"));
    const digest = vi.spyOn(crypto.subtle, "digest").mockResolvedValue(checksum);
    const attempts: number[] = [];
    const fetch = vi.fn(async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.endsWith("/upload-url")) {
        attempts.push(Date.now());
        if (Date.now() < attemptsAt.at(-1)!) {
          return Response.json({ error: "upload_quota" }, {
            status: 413, headers: hint ? { "Retry-After": hint } : undefined,
          });
        }
        return Response.json({ url: "https://storage.test/chunk" });
      }
      return new Response(null, { status: 204 });
    });
    queue = new UploadQueue({
      store, transport: createHttpTransport({ baseUrl: "/api", fetch }), retryMaxMs, random: () => 1,
    });
    try {
      await store.putTrack(track);
      queue.enqueue(meta!);
      queue.finishTrack({ ...track, stoppedAt: 4000, lastSeq: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toEqual([0]);
      expect(queue.progress()).toMatchObject({ pendingChunks: 1, pendingTracks: 1, lastError: { status: 413 } });
      expect(await store.listChunks("s1", "t1")).toEqual([meta]);

      if (hint) queue.retryNow();
      for (let i = 1; i < attemptsAt.length; i++) {
        await vi.advanceTimersByTimeAsync(attemptsAt[i]! - attemptsAt[i - 1]! - 1);
        expect(attempts).toEqual(attemptsAt.slice(0, i));
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toEqual(attemptsAt.slice(0, i + 1));
      }
      expect(fetch.mock.calls.slice(-3).map(([url]) => url)).toEqual([
        "https://storage.test/chunk", "/api/sessions/s1/tracks/t1/chunks/0/commit", "/api/sessions/s1/tracks/t1/complete",
      ]);
      expect(queue.progress()).toMatchObject({ idle: true, uploadedChunks: 1, refusedSince: null });
      expect(await store.listTracks()).toEqual([]);
    } finally {
      digest.mockRestore();
    }
  });

  it("recovers every journaled chunk after a mid-take outage", async () => {
    await store.putTrack(track);
    const metas = await putChunks(store, 3);
    transport.failAll = true;
    for (const meta of metas) queue.enqueue(meta);
    queue.finishTrack({ ...track, stoppedAt: 12000, lastSeq: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(await store.listChunks("s1", "t1")).toEqual(metas);
    expect(transport.completed).toEqual([]);
    transport.failAll = false;
    queue.retryNow();
    await queue.drain();
    expect([...transport.uploaded.keys()].sort()).toEqual(["t1/0", "t1/1", "t1/2"]);
    for (const meta of metas) expect(transport.uploaded.get(`t1/${meta.seq}`)!.data).toEqual(bytes(`chunk-${meta.seq}`));
    expect(transport.uploadCalls).toBe(6);
    expect(transport.completed).toEqual([{ ...track, stoppedAt: 12000, lastSeq: 2 }]);
  });

  it("never deletes local chunks while the server is unreachable", async () => {
    transport.failAll = true;
    for (const m of await putChunks(store, 5)) queue.enqueue(m);
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(transport.uploadCalls).toBeGreaterThan(5);
    expect(await store.listChunks("s1", "t1")).toHaveLength(5);
    expect(queue.progress()).toMatchObject({ pendingChunks: 5, idle: false });
    expect(queue.progress().lastError).toBeInstanceOf(Error);

    transport.failAll = false;
    await vi.advanceTimersByTimeAsync(30_000); // backoff is capped at 30 s
    await queue.drain();
    expect(transport.uploaded.size).toBe(5);
  });

  it("says when the server answers uploads with errors, unlike when it can't be reached", async () => {
    const [m] = await putChunks(store, 1);
    // Offline: no answer at all. Not a refusal.
    transport.failAll = true;
    queue.enqueue(m!);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queue.progress().refusedSince).toBeNull();

    // The storage answers 500 (full): refused, since the first such answer.
    transport.failAll = false;
    transport.failWith = Object.assign(new Error("HTTP 500 from storage"), { status: 500 });
    transport.failNext = 1_000;
    const since = Date.now();
    queue.retryNow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.progress().refusedSince).toBeGreaterThanOrEqual(since);
    expect(queue.progress().refusedSince).toBeLessThan(since + 1_000);
    expect(await store.listChunks("s1", "t1")).toHaveLength(1); // kept, as always

    // It takes them again: cleared.
    transport.failNext = 0;
    queue.retryNow();
    await queue.drain();
    expect(queue.progress().refusedSince).toBeNull();
    expect(isRefusal({ status: 404 })).toBe(true);
    expect(isRefusal(new TypeError("Failed to fetch"))).toBe(false);
  });

  it("retryNow skips the remaining backoff", async () => {
    transport.failNext = 5;
    const [m] = await putChunks(store, 1);
    queue.enqueue(m!);
    await vi.advanceTimersByTimeAsync(0);
    const calls = transport.uploadCalls;
    queue.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.uploadCalls).toBe(calls + 1);
  });

  it("limits parallel uploads", async () => {
    queue.close();
    queue = new UploadQueue({ store, transport, concurrency: 2 });
    transport.delayMs = 50;
    for (const m of await putChunks(store, 8)) queue.enqueue(m);
    await vi.advanceTimersByTimeAsync(1000);
    await queue.drain();
    expect(transport.uploaded.size).toBe(8);
    expect(transport.maxInflight).toBe(2);
  });

  it("uploads the oldest chunks first", async () => {
    queue.close();
    queue = new UploadQueue({ store, transport, concurrency: 1 });
    const order: number[] = [];
    const upload = transport.uploadChunk.bind(transport);
    transport.uploadChunk = async (c, mime) => (order.push(c.seq), upload(c, mime));
    const metas = await putChunks(store, 4);
    for (const m of [metas[3]!, metas[1]!, metas[0]!, metas[2]!]) queue.enqueue(m);
    await queue.drain();
    // The first enqueue starts immediately; the rest go oldest-first.
    expect(order).toEqual([3, 0, 1, 2]);
  });

  it("completes a track only after all its chunks are uploaded, then clears it locally", async () => {
    transport.delayMs = 100;
    await store.putTrack(track);
    for (const m of await putChunks(store, 3)) queue.enqueue(m);
    queue.finishTrack({ ...track, stoppedAt: 12_000, lastSeq: 2 });

    await vi.advanceTimersByTimeAsync(50);
    expect(transport.completed).toEqual([]);

    await vi.advanceTimersByTimeAsync(500);
    await queue.drain();
    expect(transport.completed).toEqual([{ ...track, stoppedAt: 12_000, lastSeq: 2 }]);
    expect(await store.listTracks()).toEqual([]);
  });

  it("retries a failed track completion", async () => {
    transport.failComplete = 1;
    await store.putTrack(track);
    queue.finishTrack({ ...track, stoppedAt: 1, lastSeq: -1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.completed).toEqual([]);
    expect(await store.listTracks()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    await queue.drain();
    expect(transport.completed).toHaveLength(1);
  });

  it("keeps the local track and surfaces a 409 refusal on completion", async () => {
    queue.close();
    const fetch = vi.fn(async () => Response.json({ error: "originals_removed" }, { status: 409 }));
    queue = new UploadQueue({ store, transport: createHttpTransport({ baseUrl: "/api", fetch }), random: () => 1 });
    const finished = { ...track, stoppedAt: 1000, lastSeq: 0 };
    await store.putTrack(finished);
    queue.finishTrack(finished);
    await vi.advanceTimersByTimeAsync(500);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await store.listTracks()).toEqual([finished]);
    expect(queue.progress()).toMatchObject({ pendingTracks: 1, idle: false, refusedSince: expect.any(Number), lastError: { status: 409 } });
  });

  it("uploads chunks that only exist in memory", async () => {
    const data = bytes("not on disk");
    queue.enqueue({ sessionId: "s1", trackId: "t1", seq: 0, startTs: 0, endTs: 1, bytes: data.byteLength }, data);
    await queue.drain();
    expect(new TextDecoder().decode(transport.uploaded.get("t1/0")!.data)).toBe("not on disk");
  });

  it("reports progress, including how far behind the upload is", async () => {
    transport.failAll = true;
    const updates: UploadProgress[] = [];
    queue.close();
    queue = new UploadQueue({ store, transport, onProgress: (p) => updates.push(p) });
    const metas = await putChunks(store, 3);
    for (const m of metas) queue.enqueue(m);
    await vi.advanceTimersByTimeAsync(0);

    const p = queue.progress();
    expect(p.pendingChunks).toBe(3);
    expect(p.pendingBytes).toBe(metas.reduce((n, m) => n + m.bytes, 0));
    expect(p.oldestPendingTs).toBe(4000);
    expect(updates.length).toBeGreaterThan(0);

    transport.failAll = false;
    queue.retryNow();
    await queue.drain();
    expect(queue.progress()).toMatchObject({ pendingChunks: 0, uploadedChunks: 3, oldestPendingTs: null, idle: true });
  });

  it("replays a body whose upload response was lost on restart", async () => {
    const finished = { ...track, stoppedAt: 4000, lastSeq: 0 };
    await store.putTrack(finished);
    const [meta] = await putChunks(store, 1);
    let received!: () => void;
    const bodyReceived = new Promise<void>(resolve => { received = resolve; });
    const bodies: ArrayBuffer[] = [];
    transport.uploadChunk = async chunk => {
      bodies.push(chunk.data);
      received();
      await new Promise<void>(() => {}); // process disappears before response
    };
    queue.enqueue(meta!);
    queue.finishTrack(finished);
    await bodyReceived;
    expect(await store.listChunks("s1", "t1")).toEqual([meta]);
    expect(transport.completed).toEqual([]);
    queue.close();
    const replay = new FakeTransport();
    const committed = new Map<string, ArrayBuffer>();
    const upload = replay.uploadChunk.bind(replay);
    replay.uploadChunk = async (chunk, mime) => {
      committed.set(`${chunk.trackId}/${chunk.seq}`, chunk.data);
      await upload(chunk, mime);
    };
    queue = new UploadQueue({ store, transport: replay });
    await queue.resume();
    await queue.drain();
    expect(bodies).toEqual([bytes("chunk-0")]);
    expect([...replay.uploaded.keys()]).toEqual(["t1/0"]);
    expect(replay.uploaded.get("t1/0")!.data).toEqual(bodies[0]);
    expect([...committed.entries()]).toEqual([["t1/0", bytes("chunk-0")]]);
    expect(replay.uploadCalls).toBe(1);
    expect(replay.completed).toEqual([finished]);
  });

  it("finalizes an interrupted track and a rejoined session", async () => {
    await store.putTrack(track);
    const oldChunks = await putChunks(store, 2);
    queue.close();
    queue = new UploadQueue({ store, transport });
    await queue.resume();
    await queue.drain();
    const rejoined = { ...track, sessionId: "s2", trackId: "t2" };
    const data = bytes("new session bytes");
    const meta = { sessionId: "s2", trackId: "t2", seq: 0, startTs: 0, endTs: 4000, bytes: data.byteLength };
    await store.putTrack(rejoined);
    await store.putChunk(meta, data);
    queue.enqueue(meta);
    queue.finishTrack({ ...rejoined, stoppedAt: 4000, lastSeq: 0 });
    await queue.drain();
    expect([...transport.uploaded.keys()].sort()).toEqual(["t1/0", "t1/1", "t2/0"]);
    for (const chunk of oldChunks) expect(transport.uploaded.get(`t1/${chunk.seq}`)!.data).toEqual(bytes(`chunk-${chunk.seq}`));
    expect(transport.uploaded.get("t2/0")!.data).toEqual(data);
    expect(transport.completed).toEqual([
      { ...track, stoppedAt: 8000, lastSeq: null, interrupted: true },
      { ...rejoined, stoppedAt: 4000, lastSeq: 0 },
    ]);
  });

  describe("resume", () => {
    it("uploads leftovers of a stopped track and completes it", async () => {
      await store.putTrack({ ...track, stoppedAt: 20_000, lastSeq: 4 });
      const metas = await putChunks(store, 5);
      for (const m of metas.slice(0, 2)) await store.deleteChunk("s1", "t1", m.seq); // uploaded before the crash

      await queue.resume();
      await queue.drain();

      expect([...transport.uploaded.keys()].sort()).toEqual(["t1/2", "t1/3", "t1/4"]);
      expect(transport.completed).toEqual([{ ...track, stoppedAt: 20_000, lastSeq: 4 }]);
      expect(await store.listTracks()).toEqual([]);
    });

    it("completes a track that crashed mid-recording as interrupted", async () => {
      await store.putTrack(track); // never reached stop()
      await putChunks(store, 3);

      await queue.resume();
      await queue.drain();

      expect(transport.uploaded.size).toBe(3);
      expect(transport.completed).toEqual([{ ...track, stoppedAt: 12_000, lastSeq: null, interrupted: true }]);
    });

    it("takes only the tracks it is asked to, when two queues share a store", async () => {
      const mask: TrackInfo = { ...track, trackId: "m1", kind: "mask", mimeType: "video/webm;codecs=vp8" };
      await store.putTrack({ ...track, stoppedAt: 8_000, lastSeq: 1 });
      await store.putTrack({ ...mask, stoppedAt: 8_000, lastSeq: 1 });
      await putChunks(store, 2);
      await putChunks(store, 2, "m1");
      const maskTransport = new FakeTransport();
      const maskQueue = new UploadQueue({ store, transport: maskTransport, random: () => 1 });
      try {
        await queue.resume({ only: (t) => t.kind !== "mask" });
        await queue.drain();
        // The recording's queue is done and idle while the mask's chunks still wait.
        expect([...transport.uploaded.keys()].sort()).toEqual(["t1/0", "t1/1"]);
        expect(queue.progress()).toMatchObject({ idle: true, pendingChunks: 0, pendingTracks: 0 });
        expect(await store.listChunks("s1", "m1")).toHaveLength(2);

        await maskQueue.resume({ only: (t) => t.kind === "mask" });
        await maskQueue.drain();
        expect([...maskTransport.uploaded.keys()].sort()).toEqual(["m1/0", "m1/1"]);
        expect(maskTransport.completed.map((t) => t.kind)).toEqual(["mask"]);
        expect(await store.listTracks()).toEqual([]);
      } finally {
        maskQueue.close();
      }
    });

    it("skips tracks held by a tab opened before the rename, under the old lock name", async () => {
      vi.stubGlobal("navigator", { locks: { query: async () => ({ held: [{ name: "opentake:track:s1:t1" }] }) } });
      try {
        await store.putTrack(track);
        await putChunks(store, 2);
        await queue.resume();
        await queue.drain();
        expect(transport.uploadCalls).toBe(0);
        expect(await store.listChunks("s1", "t1")).toHaveLength(2);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("skips tracks a live recorder in another tab still holds", async () => {
      const held = { held: [{ name: "tapry:track:s1:t1" }] };
      vi.stubGlobal("navigator", { locks: { query: async () => held } });
      try {
        await store.putTrack(track);
        await putChunks(store, 2);
        await queue.resume();
        await queue.drain();
        expect(transport.uploadCalls).toBe(0);
        expect(await store.listChunks("s1", "t1")).toHaveLength(2);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("drops a track the server says is gone (recording deleted), and keeps uploading the others", async () => {
    await store.putTrack(track);
    await store.putTrack({ ...track, trackId: "t2" });
    const gone = await putChunks(store, 3);
    const kept = await putChunks(store, 2, "t2");
    const upload = transport.uploadChunk.bind(transport);
    transport.uploadChunk = async (chunk, mimeType) => {
      if (chunk.trackId === "t1") {
        transport.uploadCalls++;
        throw new TrackGoneError("deleted");
      }
      return upload(chunk, mimeType);
    };
    for (const m of [...gone, ...kept]) queue.enqueue(m);
    queue.finishTrack({ ...track, stoppedAt: 12_000, lastSeq: 2 });
    queue.finishTrack({ ...track, trackId: "t2", stoppedAt: 8000, lastSeq: 1 });
    await queue.drain();

    expect(await store.getTrack("s1", "t1")).toBeUndefined();
    expect(await store.listChunks("s1", "t1")).toEqual([]);
    expect(transport.completed.map((c) => c.trackId)).toEqual(["t2"]);
    expect([...transport.uploaded.keys()].sort()).toEqual(["t2/0", "t2/1"]);
    // Every t1 chunk was tried at most once: no retry loop after the first 410.
    expect(transport.uploadCalls).toBeLessThanOrEqual(3 + 2);
    expect(queue.progress().lastError).toBeNull();

    // A chunk of that track turning up again (another tab, a reload) is ignored.
    queue.enqueue(gone[0]!);
    expect(queue.progress().pendingChunks).toBe(0);
  });

  it("drops the track when only its completion is refused as gone", async () => {
    await store.putTrack(track);
    transport.completeTrack = async () => {
      throw new TrackGoneError("deleted");
    };
    queue.finishTrack({ ...track, stoppedAt: 1000, lastSeq: -1 });
    await queue.drain();
    expect(await store.listTracks()).toEqual([]);
  });
});
