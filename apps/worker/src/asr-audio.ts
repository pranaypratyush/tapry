import type { FileHandle } from "node:fs/promises";
import { throwIfCancelled } from "./ffmpeg.js";

export const ASR_SAMPLE_RATE = 16_000;
export const BYTES_PER_MS = ASR_SAMPLE_RATE * 2 / 1000;
const FRAME_BYTES = 20 * BYTES_PER_MS;
const PAUSE_BYTES = 200 * BYTES_PER_MS;
const MIN_SPEECH_BYTES = 80 * BYTES_PER_MS;
const MAX_CUE_BYTES = 8000 * BYTES_PER_MS;
const RMS_THRESHOLD = 180;

/** Read an exact span, including when a regular-file read returns short. */
export async function readPcm(file: FileHandle, target: Buffer, position: number) {
  for (let offset = 0; offset < target.length;) {
    const { bytesRead } = await file.read(target, offset, target.length - offset, position + offset);
    if (!bytesRead) throw new Error("Unexpected end of normalized ASR audio");
    offset += bytesRead;
  }
}

/** Short speech regions on the original PCM timeline. Reads and uploads stay bounded. */
export async function* speechRanges(file: FileHandle, size: number) {
  let start: number | undefined;
  let lastSound = 0;
  const block = Buffer.alloc(BYTES_PER_MS * 1000);
  for (let base = 0; base < size; base += block.length) {
    throwIfCancelled();
    const bytes = Math.min(size - base, block.length);
    await readPcm(file, block.subarray(0, bytes), base);
    for (let offset = 0; offset < bytes; offset += FRAME_BYTES) {
      const frameEnd = Math.min(offset + FRAME_BYTES, bytes);
      const position = base + offset;
      if (start !== undefined && position - start >= MAX_CUE_BYTES) {
        if (lastSound - start >= MIN_SPEECH_BYTES) yield { start, end: lastSound };
        start = undefined;
      }
      let energy = 0;
      for (let i = offset; i + 1 < frameEnd; i += 2) energy += block.readInt16LE(i) ** 2;
      if (energy >= RMS_THRESHOLD ** 2 * (frameEnd - offset) / 2) {
        start ??= position;
        lastSound = base + frameEnd;
      }
      if (start === undefined) continue;
      if (base + frameEnd - lastSound >= PAUSE_BYTES) {
        if (lastSound - start >= MIN_SPEECH_BYTES) yield { start, end: lastSound };
        start = undefined;
      }
    }
  }
  if (start !== undefined && lastSound - start >= MIN_SPEECH_BYTES) yield { start, end: lastSound };
}
