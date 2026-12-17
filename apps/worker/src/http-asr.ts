import { open } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { ASR_SAMPLE_RATE, BYTES_PER_MS, readPcm, speechRanges } from "./asr-audio.js";
import { currentCancelSignal, throwIfCancelled } from "./ffmpeg.js";
import type { HttpAsrOptions, Segment } from "./transcribe.js";

export const DEFAULT_HTTP_ASR_MODEL = "qwen3-asr";
export const DEFAULT_HTTP_ASR_TIMEOUT_MS = 120_000;
export const HTTP_ASR_UNREACHABLE = "HTTP ASR engine unreachable (ECONNREFUSED)";

const CONTEXT_BYTES = 320 * BYTES_PER_MS;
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
  header.writeUInt32LE(ASR_SAMPLE_RATE, 24);
  header.writeUInt32LE(ASR_SAMPLE_RATE * 2, 28);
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

interface AsrResponse {
  text: string;
  language?: unknown;
  sample_rate?: unknown;
  segments?: unknown;
  words?: unknown;
}

/** audio.cpp offline multipart WAV with model and optional language. The details route can return alignment. */
async function requestTranscript(url: URL, wav: Buffer<ArrayBuffer>, opts: HttpAsrOptions): Promise<AsrResponse> {
  const form = new FormData();
  form.set("model", opts.model ?? DEFAULT_HTTP_ASR_MODEL);
  // Qwen3 feeds the language string directly into its recognition prompt.
  const hints = { hi: "Hindi", en: "English" };
  const language = opts.language ?? "auto";
  if (/\/transcribe\/?$/.test(url.pathname)) form.set("language", language); // Benchmark sidecar contract.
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
      let json: AsrResponse | null;
      try {
        json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new AsrRequestError("HTTP ASR returned invalid JSON");
      }
      if (typeof json?.text !== "string") throw new AsrRequestError("HTTP ASR response is missing text");
      return json;
    } catch (cause) {
      throwIfCancelled();
      const code = (cause as NodeJS.ErrnoException).code;
      const error = cause instanceof AsrRequestError ? cause :
        timeout.aborted ? new AsrRequestError("HTTP ASR request timed out") :
        new AsrRequestError(code === "ECONNREFUSED"
          ? `${HTTP_ASR_UNREACHABLE}. Start the local transcription engine.`
          : `HTTP ASR request failed (${code ?? "unknown error"})`, TRANSIENT_CODES.has(code ?? ""));
      const backoff = BACKOFF_MS[attempt];
      if (!error.transient || backoff === undefined) throw error;
      await delay(backoff, undefined, { signal: cancelled }).catch((err) => {
        throwIfCancelled();
        throw err;
      });
    }
  }
}

/** Convert audio.cpp sample offsets to the window's local milliseconds. */
function timedSpans(items: unknown, rate: unknown, textField: "word" | "text"): Segment[] {
  if (!Array.isArray(items) || typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return [];
  const spans: Segment[] = [];
  for (const item of items) {
    const start = item?.start_sample;
    const end = item?.end_sample;
    const text = item?.[textField];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
        typeof text !== "string" || !text.trim()) return [];
    spans.push({ startMs: start * 1000 / rate, endMs: end * 1000 / rate, text: text.trim() });
  }
  return spans.sort((a, b) => a.startMs - b.startMs);
}

/** Pair aligned words into cues while retaining pauses and the engine's offsets. */
function wordCues(words: Segment[]): Segment[] {
  const cues: Segment[] = [];
  for (const word of words) {
    const last = cues.at(-1);
    if (last && word.startMs - last.endMs < 180 && word.endMs - last.startMs <= 2500) {
      last.endMs = Math.max(last.endMs, word.endMs);
      last.text += ` ${word.text}`;
    } else {
      cues.push({ ...word });
    }
  }
  return cues;
}

function appendTimedCues(segments: Segment[], cues: Segment[]) {
  for (const cue of cues) {
    const last = segments.at(-1);
    if (!last || cue.startMs >= last.endMs) {
      segments.push(cue);
    } else if (cue.endMs <= last.endMs) {
      last.text += ` ${cue.text}`;
    } else {
      segments.push({ ...cue, startMs: last.endMs });
    }
  }
}

function normalizeComparison(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Cf}]/gu, "");
}

// An aligner can label only the Latin words in a mixed-script response.
// Require the timed text to cover the transcript before using its offsets.
function coversTranscript(spans: Segment[], text: string): boolean {
  if (!spans.length) return false;
  const compact = (value: string) => normalizeComparison(value).replace(/\s/gu, "");
  const transcript = compact(text);
  return Boolean(transcript) && compact(spans.map((span) => span.text).join(" ")) === transcript;
}

// Untimed text only has up to 320 ms of shared audio at a continuous cut. Compare
// one token, and preserve a complete cue even if that cue is one repeated word.
function stripContext(previous: string, text: string): string {
  const last = previous.match(/\S+$/u)?.[0];
  const next = /^(\S+)\s+(\S[\s\S]*)$/u.exec(text);
  if (!last || !next) return text;
  const normalized = normalizeComparison(last);
  return normalized && normalized === normalizeComparison(next[1]!) ? next[2]! : text;
}

export async function transcribePcm(pcmPath: string, url: URL, opts: HttpAsrOptions) {
  const file = await open(pcmPath, "r");
  const segments: Segment[] = [];
  let language: string | null = null;
  let approximate = false;
  let previousEnd = -1;
  let previousText = "";
  let crossingToken = "";
  try {
    const { size } = await file.stat();
    for await (const { start, end } of speechRanges(file, size)) {
      throwIfCancelled();
      const uploadStart = start === previousEnd ? Math.max(0, start - CONTEXT_BYTES) : start;
      const previousCrossingToken = uploadStart < start ? crossingToken : "";
      crossingToken = "";
      const bytes = end - uploadStart;
      const wav = Buffer.alloc(44 + bytes);
      wavHeader(bytes).copy(wav);
      await readPcm(file, wav.subarray(44), uploadStart);
      const response = await requestTranscript(url, wav, opts);
      if (typeof response.language === "string" && response.language.trim()) language ??= response.language.trim();
      const words = timedSpans(response.words, response.sample_rate, "word");
      const useWords = coversTranscript(words, response.text);
      const spans = useWords ? words : timedSpans(response.segments, response.sample_rate, "text");
      const low = start / BYTES_PER_MS;
      const high = end / BYTES_PER_MS;
      if (useWords || coversTranscript(spans, response.text)) {
        const origin = uploadStart / BYTES_PER_MS;
        // The preceding window owns spans centered in the shared context.
        const owned = spans.flatMap((span) => {
          const from = origin + span.startMs;
          const to = origin + span.endMs;
          if ((from + to) / 2 < low || from >= high) return [];
          // If both responses place the same token across the cut, keep the
          // copy already emitted by the preceding window.
          const token = normalizeComparison(span.text);
          if (from < low && previousCrossingToken && token === previousCrossingToken) return [];
          if (to > high) crossingToken = token;
          return [{ startMs: Math.max(low, from), endMs: Math.min(high, to), text: span.text }];
        });
        appendTimedCues(segments, useWords ? wordCues(owned) : owned);
        previousText = owned.at(-1)?.text ?? "";
      } else {
        const text = response.text.trim();
        const cue = uploadStart < start ? stripContext(previousText, text) : text;
        if (cue) {
          segments.push({ startMs: low, endMs: high, text: cue });
          approximate = true;
        }
        previousText = text;
      }
      previousEnd = end;
    }
  } finally {
    await file.close();
  }
  language ??= segments.length && opts.language && opts.language !== "auto" ? opts.language : null;
  return { language, segments, timing: approximate || !segments.length ? "approximate" as const : "engine" as const };
}
