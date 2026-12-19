import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeTemporaryDirectory } from "./temporary.js";
import { loopbackAsrUrl, transcribePcm } from "./http-asr.js";
import { run } from "./ffmpeg.js";
import { zipStored } from "./zip.js";

interface TranscriptionInput {
  ffmpeg: string;
  /** Processed audio duration. Missing legacy durations get a finite fallback budget. */
  durationMs?: number | null;
}

export interface WhisperOptions extends TranscriptionInput {
  /** whisper.cpp's `whisper-cli`. */
  whisper: string;
  /** ggml model file, e.g. ggml-base.bin (multilingual). */
  model: string;
  /** Silero VAD model for whisper.cpp. Strongly recommended: stops Whisper inventing text in silence. */
  vadModel?: string;
  /** "auto" (default) detects per speaker. */
  language?: string;
  threads?: number;
  /** Override both per-process deadlines in milliseconds. */
  timeoutMs?: number;
}

export interface HttpAsrOptions extends TranscriptionInput {
  backend: "http";
  url: string;
  /** Registered model ID in the HTTP engine. */
  model?: string;
  language?: "auto" | "hi" | "en";
  requestTimeoutMs?: number;
}

export interface Segment {
  startMs: number;
  endMs: number;
  text: string;
}

export interface SpeakerTranscript {
  speaker: string;
  language: string | null;
  segments: Segment[];
}

const UNKNOWN_AUDIO_DURATION_MS = 2 * 60 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;

function transcriptionDeadlines(opts: WhisperOptions | HttpAsrOptions) {
  const override = "backend" in opts ? undefined : opts.timeoutMs;
  if (override !== undefined && Number.isInteger(override) && override > 0 && override <= MAX_TIMER_MS) {
    return { conversion: override, inference: override };
  }
  const supplied = opts.durationMs;
  const duration = supplied != null && Number.isFinite(supplied) && supplied > 0 ? supplied : UNKNOWN_AUDIO_DURATION_MS;
  // Allow for model startup and CPU-only inference on slow hosts.
  return {
    conversion: Math.min(MAX_TIMER_MS, Math.ceil(2 * 60_000 + duration)),
    inference: Math.min(MAX_TIMER_MS, Math.ceil(5 * 60_000 + 8 * duration)),
  };
}

/** Transcribe one person's audio (any format ffmpeg reads). */
export async function transcribeAudio(audioPath: string, opts: WhisperOptions | HttpAsrOptions): Promise<{
  language: string | null;
  segments: Segment[];
  timing?: "engine" | "approximate";
}> {
  const http = "backend" in opts;
  const deadlines = transcriptionDeadlines(opts);
  const url = http ? loopbackAsrUrl(opts.url) : null;
  const work = await makeTemporaryDirectory(http ? "asr" : "whisper");
  try {
    // HTTP wraps bounded chunks of raw PCM in individual WAVs. Whisper uses one WAV.
    const audio16 = join(work, http ? "in.pcm" : "in.wav");
    await run(opts.ffmpeg, [
      "-y", "-hide_banner", "-nostdin", "-i", audioPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le",
      ...(http ? ["-f", "s16le"] : []), audio16,
    ], { timeoutMs: deadlines.conversion });
    if (http) return await transcribePcm(audio16, url!, opts);
    const outBase = join(work, "out");
    await run(
      opts.whisper,
      [
        "-m", opts.model,
        "-f", audio16,
        "-l", opts.language ?? "auto",
        "-t", String(opts.threads ?? 4),
        "-oj", "-of", outBase,
        "-np", // no progress/log noise on stdout
        "--suppress-nst", // drop non-speech tokens like [MUSIC]
        ...(opts.vadModel ? ["--vad", "-vm", opts.vadModel] : []),
      ],
      { timeoutMs: deadlines.inference },
    );
    const json = JSON.parse(await readFile(`${outBase}.json`, "utf8")) as WhisperJson;
    const segments = (json.transcription ?? [])
      .map((s) => ({ startMs: s.offsets.from, endMs: s.offsets.to, text: s.text.trim() }))
      .filter((s) => s.text && !isHallucination(s.text));
    return { language: json.result?.language ?? null, segments };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

interface WhisperJson {
  result?: { language?: string };
  transcription?: Array<{ offsets: { from: number; to: number }; text: string }>;
}

// Whisper's classic inventions on near-silence, which VAD doesn't always catch. Only exact
// whole-segment matches are dropped, so real speech containing these words is kept.
const HALLUCINATIONS = [
  /^(\[|\()?(blank_audio|silence|music|applause|laughter|inaudible)(\]|\))?\.?$/i,
  /^(thank you|thanks for watching|thank you for watching)[.!]?$/i,
  /^(sous-titrage|sous-titres).*$/i,
  /^\.+$/,
];
const isHallucination = (text: string) => HALLUCINATIONS.some((re) => re.test(text.trim()));

export interface Line {
  speaker: string;
  startMs: number;
  endMs: number;
  text: string;
}

/** Everyone's segments on one timeline, by start time. */
export function mergeSpeakers(speakers: SpeakerTranscript[]): Line[] {
  return speakers
    .flatMap((s) => s.segments.map((seg) => ({ speaker: s.speaker, ...seg })))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
function stamp(ms: number, sep: "," | ".") {
  const t = Math.max(0, Math.round(ms));
  const h = Math.floor(t / 3_600_000);
  const m = Math.floor((t % 3_600_000) / 60_000);
  const s = Math.floor((t % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(t % 1000, 3)}`;
}

/** SubRip: numbered cues, speaker name in front of each line. */
export function toSrt(lines: Line[]) {
  return lines
    .map((l, i) => `${i + 1}\n${stamp(l.startMs, ",")} --> ${stamp(l.endMs, ",")}\n${l.speaker}: ${l.text}\n`)
    .join("\n");
}

/** WebVTT with voice tags, so players and editors can tell speakers apart. */
export function toVtt(lines: Line[]) {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (
    "WEBVTT\n\n" +
    lines.map((l) => `${stamp(l.startMs, ".")} --> ${stamp(l.endMs, ".")}\n<v ${esc(l.speaker)}>${esc(l.text)}\n`).join("\n")
  );
}

/** Turns: consecutive lines of one speaker less than 3 s apart, joined into one paragraph. */
function toTurns(lines: Line[]) {
  const turns: Line[] = [];
  for (const l of lines) {
    const last = turns.at(-1);
    if (last && last.speaker === l.speaker && l.startMs - last.endMs < 3000) {
      last.text += ` ${l.text}`;
      last.endMs = l.endMs;
    } else {
      turns.push({ ...l });
    }
  }
  return turns;
}

/** Readable transcript: one paragraph per turn, consecutive lines of the same speaker joined. */
export function toTxt(lines: Line[]) {
  return toTurns(lines).map((t) => `[${stamp(t.startMs, ".").slice(0, 8)}] ${t.speaker}: ${t.text}`).join("\n\n") + "\n";
}

/**
 * Word document (.docx) for reading, quoting and coding: a title, then one paragraph per turn
 * with its time and the speaker in bold. A minimal package that Word, Pages, LibreOffice and
 * Google Docs open; qualitative-analysis tools (NVivo, ATLAS.ti, MAXQDA) import it.
 */
export function toDocx(lines: Line[], meta: { title: string; subtitle?: string }): Uint8Array {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const run = (text: string, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
  const paragraphs = [
    `<w:p><w:pPr><w:spacing w:after="120"/></w:pPr>${run(meta.title, '<w:b/><w:sz w:val="36"/>')}</w:p>`,
    ...(meta.subtitle ? [`<w:p><w:pPr><w:spacing w:after="360"/></w:pPr>${run(meta.subtitle, '<w:color w:val="6E6E73"/>')}</w:p>`] : []),
    ...toTurns(lines).map(
      (t) =>
        `<w:p><w:pPr><w:spacing w:after="200"/></w:pPr>` +
        run(`[${stamp(t.startMs, ".").slice(0, 8)}] `, '<w:color w:val="8E8E93"/>') +
        run(t.speaker, "<w:b/>") +
        run(`: ${t.text}`) +
        `</w:p>`,
    ),
  ];
  const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`;
  const enc = new TextEncoder();
  return zipStored([
    {
      name: "[Content_Types].xml",
      data: enc.encode(
        xml(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
            '<Default Extension="xml" ContentType="application/xml"/>' +
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
            "</Types>",
        ),
      ),
    },
    {
      name: "_rels/.rels",
      data: enc.encode(
        xml(
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
            "</Relationships>",
        ),
      ),
    },
    {
      name: "word/document.xml",
      data: enc.encode(
        xml(
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
            paragraphs.join("") +
            '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>' +
            "</w:body></w:document>",
        ),
      ),
    },
  ]);
}
