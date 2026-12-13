import { webcrypto } from "node:crypto";
import { expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ store: undefined as unknown }));
vi.mock("@tapry/recorder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tapry/recorder")>();
  return { ...actual, IndexedDBChunkStore: class { static async open() { return state.store; } } };
});
vi.mock("../src/lib/client/api", () => ({ loadTicket: () => ({ token: "x", participantId: "p" }) }));
vi.mock("../src/lib/client/filters", () => ({ fileFilters: () => ({}), getFilterPrefs: () => ({}), parseFilters: () => undefined, trackRegistered: () => {} }));
import { MemoryChunkStore } from "@tapry/recorder";
import { getPipeline } from "../src/lib/client/recording";
import * as recording from "../src/lib/client/recording";

it("rescans both upload queues after the recording tab loses its locks", async () => {
  const store = new MemoryChunkStore(); state.store = store;
  for (const [trackId, kind] of [["cam", "video"], ["mask", "mask"]] as const) {
    await store.putTrack({ sessionId: "s", trackId, kind, mimeType: "video/webm", startedAt: 0, meta: { recordingId: "r" } });
    await store.putChunk({ sessionId: "s", trackId, seq: 0, startTs: 0, endTs: 10, bytes: 1 }, new Uint8Array([1]).buffer);
  }
  let held = true;
  vi.stubGlobal("navigator", { locks: { query: async () => ({ held: held ? [{ name: "tapry:track:s:cam" }, { name: "tapry:track:s:mask" }] : [] }) } });
  vi.stubGlobal("crypto", webcrypto);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { requests.push(url); return new Response(url.endsWith("upload-url") ? JSON.stringify({ url: "https://storage.test/put", headers: {} }) : "{}"); });
  const pipeline = await getPipeline();
  expect((await store.listTracks()).length).toBe(2);
  expect(requests).toEqual([]);
  held = false;
  // Older clients only reopened the cached pipeline after acquiring the lock.
  if ("rescanPipeline" in recording) await recording.rescanPipeline();
  else await getPipeline();
  await Promise.all([pipeline.queue.drain(), pipeline.maskQueue.drain()]);
  expect(await store.listTracks()).toEqual([]);
  expect(requests.filter(url => url.endsWith("/complete"))).toHaveLength(2);
  pipeline.queue.close(); pipeline.maskQueue.close(); vi.unstubAllGlobals();
});
