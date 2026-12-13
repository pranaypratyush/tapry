import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHttpTransport } from "../src/http-transport.js";
import { MemoryChunkStore } from "../src/store/memory.js";
import { UploadQueue } from "../src/upload-queue.js";

const info = { sessionId: "s", trackId: "t", kind: "video" as const, mimeType: "video/webm", startedAt: 0, stoppedAt: 10, lastSeq: 2 };
const uploadUrl = "https://storage.test/put";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("crypto", {
    subtle: {
      digest: async (_algorithm: string, data: ArrayBuffer) =>
        Uint8Array.from(createHash("sha256").update(new Uint8Array(data)).digest()).buffer,
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function queueChunks(fetcher: typeof fetch, bytes: number) {
  const store = new MemoryChunkStore();
  const transport = createHttpTransport({ baseUrl: "/api", fetch: fetcher });
  const queue = new UploadQueue({ store, transport, retryBaseMs: 60_000, concurrency: 3 });
  await store.putTrack(info);
  for (let seq = 0; seq < 3; seq++) {
    const data = new Uint8Array(bytes);
    data[0] = seq;
    const meta = { sessionId: "s", trackId: "t", seq, startTs: seq, endTs: seq + 1, bytes };
    await store.putChunk(meta, data.buffer);
    queue.enqueue(meta);
  }
  queue.finishTrack(info);
  return { queue, store };
}

it.each(["upload-url", "PUT"] as const)("releases all slots after a stalled %s and retries without a reload", async (stage) => {
  let online = false;
  let stalled = 0;
  let aborted = 0;
  const commits: number[] = [];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    const presign = String(url).endsWith("/upload-url");
    if (!online && (stage === "upload-url" ? presign : init?.method === "PUT")) {
      stalled++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted++;
          reject(new Error("aborted"));
        }, { once: true });
      });
    }
    if (presign) return Response.json({ url: uploadUrl });
    const commit = String(url).match(/\/chunks\/(\d+)\/commit$/);
    if (commit) commits.push(Number(commit[1]));
    return Response.json({});
  };
  const { queue, store } = await queueChunks(fetcher, 1);
  try {
    await vi.advanceTimersByTimeAsync(29_000);
    expect(stalled).toBe(3);
    expect(aborted).toBe(0);
    expect(commits).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(aborted).toBe(3);
    expect(await store.listChunks("s", "t")).toHaveLength(3);
    expect(queue.progress().pendingChunks).toBe(3);
    online = true;
    queue.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(commits.sort()).toEqual([0, 1, 2]);
    expect(queue.progress()).toMatchObject({ idle: true, uploadedChunks: 3 });
    expect(await store.listTracks()).toEqual([]);
  } finally {
    queue.close();
  }
});

it("allows three concurrent slow PUTs to finish beyond the API deadline", async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/upload-url")) return Response.json({ url: uploadUrl });
    if (init?.method === "PUT") {
      signals.push(init.signal);
      await new Promise<void>((resolve) => setTimeout(resolve, 75_000));
      init.signal?.throwIfAborted();
    }
    return Response.json({});
  };
  const { queue, store } = await queueChunks(fetcher, 1024 * 1024);
  try {
    await vi.advanceTimersByTimeAsync(70_000);
    expect(signals).toHaveLength(3);
    expect(signals.some((signal) => signal?.aborted)).toBe(false);
    expect(queue.progress().pendingChunks).toBe(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queue.progress()).toMatchObject({ idle: true, uploadedChunks: 3 });
    expect(await store.listTracks()).toEqual([]);
  } finally {
    queue.close();
  }
});

it("bounds a stalled API response body read", async () => {
  const fetcher = (async () => new Response(new ReadableStream())) as typeof fetch;
  const transport = createHttpTransport({ baseUrl: "/api", fetch: fetcher });
  const completed = vi.fn();
  const failed = vi.fn();
  void transport.completeTrack(info).then(completed, failed);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(completed).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: "Network request timed out" }));
  expect(completed).not.toHaveBeenCalled();
});
