import { open } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { currentCancelSignal, throwIfCancelled } from "./ffmpeg.js";
import type { HttpAsrOptions, Segment } from "./transcribe.js";

export const DEFAULT_HTTP_ASR_MODEL = "qwen3-asr";
export const DEFAULT_HTTP_ASR_TIMEOUT_MS = 120_000;

const SAMPLE_RATE = 16_000;
const BYTE_RATE = SAMPLE_RATE * 2;
const WINDOW_BYTES = 30 * BYTE_RATE;
const OVERLAP_BYTES = BYTE_RATE;
const MAX_RESPONSE_BYTES = 256 * 1024;
const BACKOFF_MS = [250, 500];
const TRANSIENT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"]);

export function loopbackAsrUrl(value: string | undefined): URL {
  let url: URL | undefined;
  try {
    if (value) url = new URL(value);
  } catch {
    // Report malformed URLs with the same configuration error as non-loopback URLs.
  }
  if (!url || url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      url.username || url.password || url.hash) {
    throw new Error("TRANSCRIBE_URL must be a loopback HTTP URL (127.0.0.1, [::1], or localhost), without credentials or a fragment");
  }
  // Connect directly to loopback even if the host's resolver overrides localhost.
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

function wavHeader(bytes: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTE_RATE, 28);
  header.writeUInt16LE(2, 32); // one int16 sample per frame
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  return header;
}

class AsrRequestError extends Error {
  constructor(message: string, readonly transient = false) {
    super(message);
  }
}

/** audio.cpp POST /v1/audio/transcriptions: multipart WAV + model + optional language.
 * The offline JSON response has text and inference timing, with no speech timestamps.
 */
async function requestTranscript(url: URL, wav: Buffer<ArrayBuffer>, opts: HttpAsrOptions): Promise<string> {
  const form = new FormData();
  form.set("model", opts.model ?? DEFAULT_HTTP_ASR_MODEL);
  // Qwen3 feeds the language string directly into its recognition prompt.
  const hints = { hi: "Hindi", en: "English" };
  const language = opts.language ?? "auto";
  if (url.pathname === "/transcribe") form.set("language", language); // Benchmark sidecar contract.
  else if (language !== "auto") form.set("language", hints[language]);
  form.set("file", new Blob([wav], { type: "audio/wav" }), "chunk.wav");
  const multipart = new Response(form);
  const body = Buffer.from(await multipart.arrayBuffer());
  for (let attempt = 0; ; attempt++) {
    throwIfCancelled();
    const cancelled = currentCancelSignal();
    const timeout = AbortSignal.timeout(opts.requestTimeoutMs ?? DEFAULT_HTTP_ASR_TIMEOUT_MS);
    const signal = cancelled ? AbortSignal.any([timeout, cancelled]) : timeout;
    try {
      // Connect directly. node:http follows no redirects and the one-use agent has no proxy.
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(url, {
          method: "POST", agent: false, signal,
          headers: { "Content-Type": multipart.headers.get("Content-Type")!, "Content-Length": body.length },
        }, resolve);
        req.once("error", reject);
        req.end(body);
      });
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        res.destroy();
        throw new AsrRequestError(`HTTP ASR returned status ${status}`, status === 429 || status >= 500);
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of res) {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) throw new AsrRequestError("HTTP ASR response is too large");
        chunks.push(chunk);
      }
      let json: { text?: unknown } | null;
      try {
        json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new AsrRequestError("HTTP ASR returned invalid JSON");
      }
      if (typeof json?.text !== "string") throw new AsrRequestError("HTTP ASR response is missing text");
      return json.text.trim();
    } catch (cause) {
      throwIfCancelled();
      const code = (cause as NodeJS.ErrnoException).code;
      const error = cause instanceof AsrRequestError ? cause :
        timeout.aborted ? new AsrRequestError("HTTP ASR request timed out", true) :
        new AsrRequestError(`HTTP ASR request failed (${code ?? "unknown error"})`, TRANSIENT_CODES.has(code ?? ""));
      const backoff = BACKOFF_MS[attempt];
      if (!error.transient || backoff === undefined) throw error;
      await delay(backoff, undefined, { signal: cancelled }).catch((err) => {
        throwIfCancelled();
        throw err;
      });
    }
  }
}

// A one-second overlap can repeat a few words. Only compare the preceding suffix
// against this window's prefix, without changing the spelling of retained words.
function trimOverlap(previous: string, current: string): string {
  if (!previous || !current) return current;
  const before = previous.split(/\s+/u);
  const after = current.split(/\s+/u);
  const normalize = (word: string) => word.normalize("NFC").toLowerCase().replace(/^\p{P}+|\p{P}+$/gu, "") || word;
  const suffix = before.slice(-8).map(normalize);
  const prefix = after.slice(0, 8).map(normalize);
  for (let words = Math.min(suffix.length, prefix.length); words > 0; words--) {
    if (suffix.slice(-words).every((word, index) => word === prefix[index])) return after.slice(words).join(" ");
  }
  return current;
}

/** Read a normalized mono PCM file one window at a time, wrapping each in a WAV header. */
export async function transcribePcm(pcmPath: string, url: URL, opts: HttpAsrOptions) {
  const file = await open(pcmPath, "r");
  const segments: Segment[] = [];
  let previous = "";
  try {
    const { size } = await file.stat();
    let covered = 0;
    for (let start = 0; covered < size; start += WINDOW_BYTES - OVERLAP_BYTES) {
      throwIfCancelled();
      const bytes = Math.min(WINDOW_BYTES, size - start);
      const wav = Buffer.alloc(44 + bytes);
      wavHeader(bytes).copy(wav);
      for (let offset = 0; offset < bytes;) {
        const { bytesRead } = await file.read(wav, 44 + offset, bytes - offset, start + offset);
        if (!bytesRead) throw new Error("Unexpected end of normalized ASR audio");
        offset += bytesRead;
      }
      const current = await requestTranscript(url, wav, opts);
      const text = trimOverlap(previous, current);
      const end = start + bytes;
      if (text) {
        segments.push({ startMs: covered * 1000 / BYTE_RATE, endMs: end * 1000 / BYTE_RATE, text });
      }
      covered = end;
      previous = current;
    }
  } finally {
    await file.close();
  }
  return { language: segments.length && opts.language && opts.language !== "auto" ? opts.language : null, segments, timing: "approximate" as const };
}
