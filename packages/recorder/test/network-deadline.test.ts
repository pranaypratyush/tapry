import { webcrypto } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createHttpTransport } from "../src/http-transport.js";
import { MemoryChunkStore } from "../src/store/memory.js";
import { UploadQueue } from "../src/upload-queue.js";
import { flush } from "./fakes.js";

it("releases all occupied upload slots after abort and resumes without reload", async () => {
  vi.stubGlobal("crypto", webcrypto);
  let online = false; let aborted = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!online) return await new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => { aborted++; reject(new Error("aborted")); }, { once: true }));
    if (String(url).endsWith("/upload-url")) return new Response(JSON.stringify({ url: "https://storage.test/put", headers: {} }));
    return new Response("{}");
  }) as typeof fetch;
  const store = new MemoryChunkStore();
  const transport = createHttpTransport({ baseUrl: "/api", fetch: fetcher, apiTimeoutMs: 20, putTimeoutMs: 20 });
  const queue = new UploadQueue({ store, transport, retryBaseMs: 60_000, concurrency: 3 });
  const info = { sessionId: "s", trackId: "t", kind: "video" as const, mimeType: "video/webm", startedAt: 0, stoppedAt: 10, lastSeq: 2 };
  await store.putTrack(info);
  for (let seq = 0; seq < 3; seq++) {
    const meta = { sessionId: "s", trackId: "t", seq, startTs: seq, endTs: seq + 1, bytes: 1 };
    await store.putChunk(meta, new Uint8Array([seq]).buffer); queue.enqueue(meta);
  }
  queue.finishTrack(info);
  await new Promise(resolve => setTimeout(resolve, 50)); await flush();
  expect(aborted).toBe(3);
  expect(queue.progress().pendingChunks).toBe(3);
  online = true; queue.retryNow(); await queue.drain();
  expect(queue.progress().uploadedChunks).toBe(3);
  expect(await store.listTracks()).toEqual([]);
  queue.close(); vi.unstubAllGlobals();
});

it("bounds API response body reads", async () => {
  const fetcher = (async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) })) as unknown as typeof fetch;
  const transport = createHttpTransport({ baseUrl: "/api", fetch: fetcher, apiTimeoutMs: 10 });
  await expect(transport.completeTrack({ sessionId: "s", trackId: "t", kind: "video", mimeType: "video/webm", startedAt: 0, stoppedAt: 1, lastSeq: -1 })).rejects.toThrow("timed out");
});
