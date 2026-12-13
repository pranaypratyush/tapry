import type { StoredChunk } from "./types.js";

/** 60 MiB leaves headroom below the API's 64 MiB limit. */
export const CHUNK_SLICE_BYTES = 60 * 1024 * 1024;

export function splitStoredChunk(chunk: StoredChunk): StoredChunk[] {
  const slices: StoredChunk[] = [];
  for (let offset = 0; offset < chunk.data.byteLength; offset += CHUNK_SLICE_BYTES) {
    const end = Math.min(offset + CHUNK_SLICE_BYTES, chunk.data.byteLength);
    slices.push({ ...chunk, seq: chunk.seq + slices.length, bytes: end - offset,
      startTs: chunk.startTs + Math.round((chunk.endTs - chunk.startTs) * offset / chunk.data.byteLength),
      endTs: chunk.startTs + Math.round((chunk.endTs - chunk.startTs) * end / chunk.data.byteLength),
      data: chunk.data.slice(offset, end) });
  }
  return slices;
}
