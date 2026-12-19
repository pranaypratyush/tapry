import { combinedOverlays, type CombinedOverlay } from "./combined-visibility.js";
import { detectSpeech, speakerShots, type Interval, type Shot } from "./speaker.js";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { availableParallelism } from "node:os";
import { pipeline as streamPipeline } from "node:stream/promises";
import { BRIGHTNESS_VALUES, LOOK_VALUES, NO_FILTERS, VIDEO_TIERS, ffmpegFrameRate, videoTier, type FilterSpan, type FrameRate, type TrackFilters, type VideoHeight, type VideoQuality } from "@tapry/shared";
import { CancelledError, FfmpegError, isStorageFailure, probeDurationMs, probeFrameTimesMs, probeStreams, probeVideoHeight, run, throwIfCancelled } from "./ffmpeg.js";
import { canEncodeNvenc, h264Args, runVideo, VideoEncodeError, type VideoEncoder, type VideoEncoderResult } from "./video-encoder.js";

export interface TrackInput {
  trackId: string;
  participantId: string;
  participantName: string;
  /**
   * "screen": what the person shared from their display, picture only. Each time they shared is
   * a track of its own; together they become one file, black while nothing was shared.
   */
  kind: "audio" | "video" | "screen";
  /** The track's chunks concatenated in seq order (WebM or MP4 as MediaRecorder wrote it). */
  rawPath: string;
  /** Track start minus recording start, server clock. Positive: the track started late. */
  offsetMs: number;
  /** A chunk is missing from the middle: time the sound by its timestamps, so what follows stays in place. */
  hasGaps?: boolean;
  /**
   * What the person chose for how they look and sound. The upload is untouched: these are
   * applied here, to their files. Left out: the files are as recorded.
   */
  filters?: TrackFilters;
  /** When the track's last chunk ended, minus recording start. Left out: it ran to the end of the recording. */
  endOffsetMs?: number;
  /**
   * For a camera track whose filters blur the background: the mask the person's device recorded
   * with it. Left out, unreadable or not covering the video: the file is rendered without the
   * blur and `onFilterFailed` says so, unless a known upload gap requires whole-frame blur.
   */
  mask?: MaskInput;
  /**
   * The person changed their filters during the recording: each stretch with something on, in
   * time from the recording's start. Given, it replaces `filters` and `mask`: the look, the
   * noise removal and the blur each apply only during their stretches, and the rest of the file
   * is as recorded, so the file follows what the call showed.
   */
  filterSpans?: FilterSpan[];
  /** With `filterSpans` that blur: the person's masks, each used for the time it covers. */
  masks?: MaskInput[];
  /** A finalized mask lost upload chunks. Protect blur-on intervals without usable mask coverage. */
  blurForMissingMask?: boolean;
}

/** Pre-render settings: validation and fallback may still remove an effect or mask.
 * Legacy metadata preserves the existing empty-span audio rule and conservative direct admission. */
export type EffectiveEffects =
  | { mode: "legacy"; filters: TrackFilters | undefined; mask: MaskInput | undefined; emptySpans?: true; inactiveMasks?: MaskInput[] }
  | { mode: "timeline"; spans: FilterSpan[]; masks: MaskInput[] | undefined };

export function effectiveEffects(track: Pick<TrackInput, "filters" | "filterSpans" | "mask" | "masks">): EffectiveEffects {
  return track.filterSpans?.length
    ? { mode: "timeline", spans: track.filterSpans, masks: track.masks }
    : { mode: "legacy", filters: track.filters, mask: track.mask,
        ...(track.filterSpans && { emptySpans: true as const }), ...(track.masks?.length && { inactiveMasks: track.masks }) };
}

/** A planned per-person file; unreadable pieces may still be skipped during rendering. */
export interface OutputRecipe {
  participantId: string;
  kind: TrackInput["kind"];
  pieces: TrackInput[];
  fileName: string;
  contentType: string;
  mergePieces: boolean;
}

export function buildOutputRecipes(tracks: TrackInput[]): OutputRecipe[] {
  const names = uniqueNames(tracks);
  return groupBy(tracks, (track) => `${track.participantId}\u0000${track.kind}`)
    .map((pieces) => {
      const first = pieces[0]!;
      const ext = first.kind === "audio" ? "wav" : "mp4";
      return {
        participantId: first.participantId, kind: first.kind, pieces,
        fileName: `${names.get(first.trackId)!} - ${first.kind}.${ext}`,
        contentType: first.kind === "audio" ? "audio/wav" : "video/mp4",
        mergePieces: pieces.length !== 1 || first.kind === "screen",
      };
    });
}

/** A person's mask track: a small black-and-white video, white where the person is. */
export interface MaskInput {
  /** Its chunks concatenated in seq order, like a track's `rawPath`. */
  rawPath: string;
  /** Mask start minus recording start, server clock (the mask's own, not the camera's). */
  offsetMs: number;
}

/** A track or file left out because ffmpeg couldn't read or render it. */
export interface SkippedTrack {
  trackId?: string;
  participantId?: string;
  participantName?: string;
  kind: "audio" | "video" | "screen" | "combined";
  reason: string;
}

/** A filter notice for a person's rendered file. */
export interface FilterFailure {
  participantId: string;
  name: string;
  kind: "audio" | "video";
  /** Time rendered with whole-frame blur when a background mask was unavailable. */
  blurFallbackMs?: number;
}

export interface DirectCompositionFallback {
  event: "direct_composition_fallback";
  reason: string;
  ffmpegExitCode: number | null;
  elapsedMs: number;
}

export interface PipelineOptions {
  /** A track was left out and the rest rendered without it. */
  onSkipped?: (skipped: SkippedTrack) => void;
  /** A person's filters were missed or whole-frame blur was needed for more than five seconds. */
  onFilterFailed?: (failed: FilterFailure) => void;
  ffmpeg: string;
  ffprobe: string;
  /** Scratch folder for outputs; the caller uploads and deletes it. */
  workDir: string;
  /** Recording length (Record → Stop). Every output is exactly this long. */
  durationMs: number;
  /**
   * The studio's video quality. 720p and 1080p: every person's video is that size. 2160p (4K):
   * each person's video keeps the size their camera delivered, up to 4K and never under 1080p.
   */
  videoQuality: VideoQuality;
  /** Final H.264 encoder. NVENC falls back to a fresh CPU render if unavailable or if an encode fails. */
  videoEncoder?: VideoEncoder;
  /** Decode the completed video inputs to the combined MP4 on CUDA when using NVENC. */
  videoHwaccel?: "none" | "cuda";
  /** Encoder used for the completed video files. Omitted for audio-only output. */
  onVideoEncoder?: (result: VideoEncoderResult) => void;
  /** One event when a failed direct attempt is about to retry conventionally. */
  onDirectCompositionFallback?: (event: DirectCompositionFallback) => void;
  /** Override the logical CPU budget used by the direct graph. */
  availableParallelism?: () => number;
  /** Frames a second of every video file. Left out: 30. */
  frameRate?: FrameRate;
  /** Per ffmpeg invocation. Default: 10× real time, at least 2 minutes. */
  timeoutMs?: number;
  /** Font for names on the combined video's tiles. Unset: found automatically; null: no names. */
  font?: string | null;
  /** Names on the camera tiles of the combined video (default: yes). A tile without a camera always has its name. */
  nameLabels?: boolean;
  /**
   * The combined video: everyone side by side throughout ("grid", the default), or the person
   * who has the floor full frame and the grid while several talk or nobody does ("speaker").
   */
  combinedLayout?: "grid" | "speaker";
  /** A PNG to put in the top-right corner of the combined video (the studio's logo). */
  logoPath?: string;
  /** Level every person's audio, and the combined mix, to this target. Unset or null: left as recorded. */
  loudness?: LoudnessTarget | null;
  /** For one guest's audio and camera inputs, return only their camera file. */
  guestVideoOnly?: boolean;
  /** Audio files as WAV (default) or FLAC (lossless, about half the size). */
  audioFormat?: "wav" | "flac";
  /** Told before each file is rendered: how many are done, of how many, and which one is next. */
  onProgress?: (p: { done: number; total: number; current: string }) => void;
}

export interface LoudnessTarget {
  /** Integrated loudness to aim for (EBU R128, LUFS). */
  lufs: number;
  /** Never let the true peak go above this (dBTP): the gain is lowered instead. */
  truePeakDb: number;
  /** Most a quiet track is raised, so a near-silent mic doesn't become loud hiss. */
  maxBoostDb: number;
}

/** What podcast platforms ask for (Apple: -16 LUFS, peaks under -1 dBTP). */
export const PODCAST_LOUDNESS: LoudnessTarget = { lufs: -16, truePeakDb: -1, maxBoostDb: 20 };

export interface LoudnessMeasurement {
  /** Integrated loudness in LUFS; null for silence (nothing above the -70 LUFS gate). */
  integrated: number | null;
  /** True peak in dBTP; null for digital silence. */
  truePeak: number | null;
}

export interface OutputFile {
  kind: "audio" | "video" | "screen" | "combined";
  /** A shared screen: when it was shared, in seconds from the recording's start. */
  intervals?: Array<[number, number]>;
  trackId?: string;
  participantId?: string;
  path: string;
  fileName: string;
  contentType: string;
  durationMs: number | null;
  /** Gain applied to level the audio (dB), when loudness levelling is on and the file has sound. */
  gainDb?: number;
  /** The person's sound before noise removal ("Sam - audio (original).wav"), kept next to the cleaned file. */
  original?: boolean;
}

/** The frame rate of the video files unless the studio chose another. */
const FPS = "30";
/** The studio's frame rate as ffmpeg takes it. */
const rate = (opts: Pick<PipelineOptions, "frameRate">) => (opts.frameRate ? ffmpegFrameRate(opts.frameRate) : FPS);
/** The frame a shared screen is kept in (1920×1080), whatever the window's shape. */
const SCREEN_HEIGHT = 1080;

/**
 * Most bits per second a person's processed video may use: what the browser recorded at
 * (apps/web recording.ts). x264 aims for quality (CRF 20) but never spends more than the original
 * had, so noisy or busy footage can't come out bigger than the upload without being better.
 */
export const VIDEO_MAX_BITRATE = Object.fromEntries(VIDEO_TIERS.map((t) => [t.height, t.bitrate])) as Record<VideoHeight, number>;

/** A person's final video targets constant quality within the recording tier's bitrate. */
function cappedVideo(height: VideoHeight, encoder: VideoEncoder) {
  return h264Args(encoder, 20, VIDEO_MAX_BITRATE[height]);
}

// FFmpeg 9.1's nmr and twoloop AAC coders can stall on delayed audio (adelay + apad).
const AAC_ARGS = ["-c:a", "aac", "-aac_coder", "fast", "-b:a", "192k"];

const TILE_BG = "0x202020";
/** The sharer's camera in the corner of the combined video while their screen fills it. */
const PIP = { w: 352, h: 198, margin: 28 };
/** The studio's logo on the combined video: at most this big, this far from the corner, slightly see-through. */
const LOGO = { maxW: 300, h: 64, margin: 36, opacity: 0.9 };

/** Join chunk files into one, in the order given. MediaRecorder chunks are byte-continuous. */
export async function concatChunks(chunkPaths: string[], outPath: string) {
  const out = createWriteStream(outPath);
  // Written by hand: piping each chunk into the one output left its listeners on it, and Node
  // warned of a leak for every recording of more than ten chunks.
  const failed = new Promise<never>((_, reject) => out.once("error", reject));
  const write = async () => {
    for (const p of chunkPaths) {
      for await (const part of createReadStream(p)) {
        if (!out.write(part)) await once(out, "drain");
      }
    }
    await new Promise<void>((resolve) => out.end(() => resolve()));
  };
  await Promise.race([write(), failed]);
}

const sec = (ms: number) => (ms / 1000).toFixed(3);

interface VideoAlignment {
  fps: string;
  end: "clone" | "black";
  blackFromMs?: number;
}

interface SourceAlignmentPlan {
  trimMs: number;
  padMs: number;
  audioClock: "samples" | "timestamps";
  video: VideoAlignment | null;
}

/** Timing of one source on the recording timeline, before building FFmpeg filters. */
export function planSourceAlignment(
  track: Pick<TrackInput, "kind" | "offsetMs" | "hasGaps" | "endOffsetMs">,
  multi: boolean,
  fps: string,
): SourceAlignmentPlan {
  const { kind, offsetMs, hasGaps, endOffsetMs } = track;
  const blackFromMs = kind === "screen" && endOffsetMs !== undefined ? Math.max(0, endOffsetMs) : undefined;
  return {
    trimMs: Math.max(0, Math.round(-offsetMs)),
    padMs: Math.max(0, Math.round(offsetMs)),
    audioClock: hasGaps ? "timestamps" : "samples",
    video: kind === "audio" ? null : {
      fps,
      // Hold sparse screen frames through the last chunk's time, then black out the picture.
      end: multi && kind !== "screen" ? "black" : "clone",
      ...(blackFromMs !== undefined ? { blackFromMs } : {}),
    },
  };
}

/**
 * Filters that put a track on the recording's timeline: a late start is padded with
 * silence / black, an early start (clock error) is trimmed, the end is padded so -t can
 * cut every output to the same length.
 */
export function alignmentFilters(
  kind: "audio" | "video",
  offsetMs: number,
  /** How video ends: freeze the last frame (a whole track), or black (one piece of several). */
  videoEnd: "clone" | "black" = "clone",
  hasGaps = false,
  /** Frames a second, as ffmpeg takes it. */
  fps: string = FPS,
): string {
  const plan = planSourceAlignment({ kind, offsetMs, hasGaps }, videoEnd !== "clone", fps);
  return plan.video ? videoAlignmentFilters(plan, plan.video) : audioAlignmentFilters(plan);
}

function audioAlignmentFilters({ trimMs, padMs, audioClock }: SourceAlignmentPlan): string {
  return [
    // Time audio by sample count from 0. Container timestamps can start below zero
    // (Opus pre-skip) or jitter, which would make -t cut files a few ms short.
    // With a chunk missing, that count would pull everything after the gap earlier, so the
    // timestamps decide and the gap becomes silence (under 10 ms later than a whole track).
    audioClock === "timestamps" ? "aresample=48000:async=1:first_pts=0" : "aresample=48000,asetpts=N/SR/TB",
    trimMs ? `atrim=start=${sec(trimMs)},asetpts=PTS-STARTPTS` : "",
    padMs ? `adelay=${padMs}:all=1` : "",
    "apad",
  ]
    .filter(Boolean)
    .join(",");
}

function videoAlignmentFilters({ trimMs, padMs }: SourceAlignmentPlan, { fps, end }: VideoAlignment, screen = false): string {
  const start = padMs ? `tpad=start_duration=${sec(padMs)}:start_mode=add:color=black` : "";
  const stop = end === "clone" ? "tpad=stop=-1:stop_mode=clone" : "tpad=stop=-1:stop_mode=add:color=black";
  return [
    trimMs ? `trim=start=${sec(trimMs)},setpts=PTS-STARTPTS` : "",
    // MediaRecorder writes variable frame rate; editors want constant.
    `fps=${fps}`,
    // Clone a screen's last frame on its source clock before shifting the entire stream.
    // FFmpeg can otherwise restart the cloned tail at the unpadded EOF timestamp.
    ...(screen ? [stop, start] : [start, stop]),
  ]
    .filter(Boolean)
    .join(",");
}

function screenBlackout(endMs: number | undefined) {
  return endMs === undefined ? "" : `,drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='gte(t,${sec(endMs)})'`;
}

function screenIntervals(pieces: TrackInput[], durationMs: number): [number, number][] {
  return pieces.map((piece): [number, number] => [
    Math.max(0, piece.offsetMs) / 1000, Math.min(durationMs, piece.endOffsetMs ?? durationMs) / 1000,
  ]).filter(([start, end]) => end > start);
}

/** ffmpeg prints numbers its own way; ours are short and exact ("1.08", never "1.0799999"). */
const num = (n: number) => String(Math.round(n * 1000) / 1000);

/**
 * The picture filters a person chose, as an ffmpeg filter chain; "" when there are none, so a
 * track without filters is rendered with exactly the command it always was. The numbers come
 * from the shared tables the live preview uses too.
 * - brightness and look: eq (light, contrast, gamma, saturation; black and white is saturation 0);
 * - warm / cool: colortemperature (not for black and white);
 * - touch-up: a bilateral filter on the luma, which smooths skin and keeps edges.
 * All three exist in ffmpeg 5.1 (Debian bookworm, the Docker image) and later.
 */
export function videoLookFilters(filters: TrackFilters | undefined): string {
  if (!filters) return "";
  const light = BRIGHTNESS_VALUES[filters.brightness];
  const look = LOOK_VALUES[filters.look];
  const chain: string[] = [];
  if (light.brightness !== 0 || light.contrast !== 1 || light.gamma !== 1 || look.saturation !== 1) {
    chain.push(`eq=brightness=${num(light.brightness)}:contrast=${num(light.contrast)}:gamma=${num(light.gamma)}:saturation=${num(look.saturation)}`);
  }
  if (look.saturation !== 0 && look.temperature !== 6500) chain.push(`colortemperature=temperature=${num(look.temperature)}`);
  if (filters.touchUp) chain.push(TOUCH_UP);
  return chain.join(",");
}

/** FFmpeg rejects trees deeper than 100. Keep short expressions byte-for-byte stable. */
export function sumEnableTerms(terms: readonly string[]): string {
  if (terms.length <= 100) return terms.join("+");
  const balancedSum = (start: number, end: number): string => {
    if (end - start === 1) return terms[start]!;
    const middle = Math.floor((start + end) / 2);
    return `(${balancedSum(start, middle)}+${balancedSum(middle, end)})`;
  };
  return balancedSum(0, terms.length);
}

/** A stretch of time as ffmpeg's `enable` takes it, in seconds. */
const during = (fromMs: number, toMs: number) => `between(t,${sec(Math.max(0, fromMs))},${sec(Math.max(0, toMs))})`;
/** True during any of these stretches ([from, to] in ms). */
const duringAny = (ranges: Array<[number, number]>) => sumEnableTerms(ranges.map(([a, b]) => during(a, b)));
/** Far past the end of any recording: a stretch that runs to the end. */
const TO_THE_END_MS = 7 * 86_400_000;

/**
 * The picture filters of a person who changed them during the recording: each stretch's chain
 * (as `videoLookFilters` makes it) switched on only for its time. They go on the camera's own
 * frames, before alignment, so the times are the track's own: the recording's, less where the
 * track starts in it. "" when no stretch changes the picture.
 */
export function timedLookFilters(spans: FilterSpan[], offsetMs: number): string {
  const chain: string[] = [];
  for (const span of spans) {
    const to = (span.toMs ?? TO_THE_END_MS) - offsetMs;
    if (to <= 0) continue;
    const when = during(span.fromMs - offsetMs, to);
    for (const filter of videoLookFilters(span.filters).split(",").filter(Boolean)) chain.push(`${filter}:enable='${when}'`);
  }
  return chain.join(",");
}

/**
 * "Others see me mirrored": the finished picture flipped, for the whole file or for the
 * stretches it was on; "" when it never was. It goes last, on the picture already on the
 * recording's timeline: after the blur (the mask is of the camera as it was) and the padding.
 */
export function mirrorFilter(track: Pick<TrackInput, "filters" | "filterSpans">, durationMs: number): string {
  const effects = effectiveEffects(track);
  if (effects.mode === "legacy") return effects.filters?.mirrored ? "hflip" : "";
  const ranges = spanRanges(effects.spans, (f) => f.mirrored === true, durationMs);
  // hflip takes no settings of its own, so `enable` is its first: "hflip=enable=…".
  return ranges.length ? `hflip=enable='${duringAny(ranges)}'` : "";
}

/** The stretches (ms from the recording's start, cut to `endMs`) during which `on` holds. */
export function spanRanges(spans: FilterSpan[], on: (f: TrackFilters) => boolean, endMs: number): Array<[number, number]> {
  return spans
    .filter((s) => on(s.filters))
    .map((s): [number, number] => [Math.max(0, s.fromMs), Math.min(endMs, s.toMs ?? endMs)])
    .filter(([a, b]) => b > a);
}

/**
 * Noise removal for part of the time only, on sound already on the recording's timeline: the
 * cleaned copy (`clean`, as `audioCleanFilters` makes it, so it lines up exactly) is heard
 * during the stretches and the untouched one outside them.
 */
export function timedCleanFilters(clean: string, ranges: Array<[number, number]>): string {
  if (!clean || ranges.length === 0) return "";
  const when = duringAny(ranges);
  return [
    "asplit[dry][wet]",
    `[dry]volume=0:enable='${when}'[d]`,
    `[wet]${clean},volume=0:enable='not(${when})'[w]`,
    "[d][w]amix=inputs=2:normalize=0:dropout_transition=0",
  ].join(";");
}

/**
 * Mask tolerance in ms. Short edges are blurred whole, and short interior gaps hold the
 * last mask frame. Timeline masks blur the whole picture during longer interior gaps.
 * Legacy masks require coverage within this tolerance across the full camera track.
 */
export const MASK_MAX_GAP_MS = 1000;

/**
 * The filter graph (-filter_complex, video out as [v]) that blurs a camera's background.
 * Input 0 is the camera, input 1 the mask.
 * - The camera goes through exactly what it does without the blur (look, alignment, scale), so
 *   the same frames come out at the same times; only then is it split into a sharp and a
 *   blurred copy. Black that fills a late start stays black: blurred black is black.
 * - The mask is put on the recording's timeline with its own offset at the same constant frame
 *   rate (it is recorded at fewer frames a second: each one is held), black (nobody there) where
 *   it has no frames, stretched to full contrast, scaled to the picture and softened at the edge.
 * - The sharp copy shows through where the mask is white (alphamerge + overlay, which treats
 *   the colour planes correctly); where it is fully white the pixels are the camera's own.
 * `frame` is what follows for a piece of several (the padding to 16:9), or "".
 */
export function backgroundBlurGraph(o: { look: string; align: string; scale: string; frame: string; maskOffsetMs: number; height: number; fps?: string; mirror?: string }): string {
  const late = Math.max(0, Math.round(o.maskOffsetMs));
  const early = Math.max(0, Math.round(-o.maskOffsetMs));
  const mask = [
    "format=gray",
    early ? `trim=start=${sec(early)},setpts=PTS-STARTPTS` : "",
    // From 0, so the first frames of the picture never wait for the mask's first frame.
    `fps=${o.fps ?? FPS}:start_time=0`,
    late ? `tpad=start_duration=${sec(late)}:start_mode=add:color=black` : "",
    "tpad=stop=-1:stop_mode=add:color=black",
    // Video compression leaves the white a little grey and the black a little light.
    "lut=y='clip((val-64)*2,0,255)'",
  ]
    .filter(Boolean)
    .join(",");
  return [
    `[0:v]${o.look ? `${o.look},` : ""}${o.align},${o.scale},format=yuv420p,split[sharp][soft]`,
    `[soft]gblur=sigma=${num(o.height / 54)}[bg]`,
    `[1:v]${mask}[mask]`,
    "[mask][sharp]scale2ref=flags=bilinear[fit][person]",
    `[fit]gblur=sigma=${num(o.height / 270)}[edge]`,
    "[person][edge]alphamerge[fg]",
    `[bg][fg]overlay=format=yuv420${o.frame ? `,${o.frame}` : ""}${o.mirror ? `,${o.mirror}` : ""},format=yuv420p[v]`,
  ].join(";");
}

type TimeRange = [number, number];

function mergeTimeRanges(ranges: TimeRange[]): TimeRange[] {
  const merged: TimeRange[] = [];
  for (const [start, end] of [...ranges].sort(([a], [b]) => a - b)) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** Both inputs are sorted and merged. Endpoints have zero duration. */
function subtractTimeRanges(ranges: TimeRange[], covered: TimeRange[]): TimeRange[] {
  const remaining: TimeRange[] = [];
  let index = 0;
  for (const [start, end] of ranges) {
    let cursor = start;
    while (index < covered.length) {
      const [a, b] = covered[index]!;
      if (a >= end) break;
      if (a > cursor) remaining.push([cursor, a]);
      cursor = Math.max(cursor, b);
      if (cursor >= end) break;
      index++;
    }
    if (cursor < end) remaining.push([cursor, end]);
  }
  return remaining;
}

/** A mask and the stretches (ms from the recording's start) it blurs the background for. */
export interface TimedMask {
  maskOffsetMs: number;
  ranges: TimeRange[];
  /** Interior stretches within ranges that need whole-frame blur. */
  gaps?: TimeRange[];
  /** First and last packet times on the recording timeline, when known. */
  sourceRange?: TimeRange;
}

/**
 * Background blur for part of the time only (-filter_complex, video out as [v]). Input 0 is
 * the camera, inputs 1.. the masks, in order. Each mask makes the blurred picture exactly as
 * `backgroundBlurGraph` does. Lay whole-frame blur over the plain picture during uncovered times,
 * then layer each mask's picture during the stretches where it can be used.
 */
export function timedBlurGraph(o: {
  look: string; align: string; scale: string; frame: string; masks: TimedMask[]; uncovered?: TimeRange[];
  blurOffAt?: ReadonlySet<number>; height: number; fps?: string; mirror?: string;
}): string {
  const n = o.masks.length;
  const gaps = mergeTimeRanges([...o.uncovered ?? [], ...o.masks.flatMap((m) => m.gaps ?? [])]);
  const backgrounds = o.masks.map((_, k) => `[bg${k}]`);
  if (gaps.length) backgrounds.push("[whole]");
  const graph = [
    `[0:v]${o.look ? `${o.look},` : ""}${o.align},${o.scale},format=yuv420p,split=${n + 2}[base][soft]${o.masks.map((_, k) => `[sharp${k}]`).join("")}`,
    `[soft]gblur=sigma=${num(o.height / 54)}${backgrounds.length > 1 ? `,split=${backgrounds.length}` : ""}${backgrounds.join("")}`,
  ];
  const duringFallback = (a: number, b: number) =>
    o.blurOffAt?.has(b) ? `gte(t,${sec(a)})*lt(t,${sec(b)})` : during(a, b);
  let last = "base";
  if (gaps.length) {
    // At a switch-off the frame belongs to the next state. At mask handoffs keep
    // covering the endpoint so it stays blurred while the gap disables the mask.
    const when = sumEnableTerms(gaps.map(([a, b]) => duringFallback(a, b)));
    graph.push(`[base][whole]overlay=format=yuv420:enable='${when}'[gapBlur]`);
    last = "gapBlur";
  }
  o.masks.forEach((m, k) => {
    const late = Math.max(0, Math.round(m.maskOffsetMs));
    const early = Math.max(0, Math.round(-m.maskOffsetMs));
    const mask = [
      "format=gray",
      // Preserve the remaining gap if the recording starts partway through one.
      early ? `setpts=PTS-${sec(early)}/TB` : "",
      `fps=${o.fps ?? FPS}:start_time=0`,
      late ? `tpad=start_duration=${sec(late)}:start_mode=add:color=black` : "",
      "tpad=stop=-1:stop_mode=add:color=black",
      "lut=y='clip((val-64)*2,0,255)'",
    ]
      .filter(Boolean)
      .join(",");
    // Short tails use black mask padding, which blurs the whole frame.
    const sourceEnd = m.sourceRange?.[1];
    const when = sumEnableTerms(m.ranges.map(([a, b]) =>
      sourceEnd !== undefined && b > sourceEnd ? duringFallback(a, b) : during(a, b)));
    const enabled = m.gaps?.length ? `(${when})*not(${duringAny(mergeTimeRanges(m.gaps))})` : when;
    graph.push(
      `[${k + 1}:v]${mask}[mask${k}]`,
      `[mask${k}][sharp${k}]scale2ref=flags=bilinear[fit${k}][person${k}]`,
      `[fit${k}]gblur=sigma=${num(o.height / 270)}[edge${k}]`,
      `[person${k}][edge${k}]alphamerge[fg${k}]`,
      `[bg${k}][fg${k}]overlay=format=yuv420[blur${k}]`,
      `[${last}][blur${k}]overlay=format=yuv420:enable='${enabled}'[out${k}]`,
    );
    last = `out${k}`;
  });
  graph.push(`[${last}]${o.frame ? `${o.frame},` : ""}${o.mirror ? `${o.mirror},` : ""}format=yuv420p[v]`);
  return graph.join(";");
}

/** Touch-up: small sigmas, luma only, so skin evens out while eyes, hair and edges stay sharp. */
const TOUCH_UP = "bilateral=sigmaS=3:sigmaR=0.05:planes=1";

/** What was measured for noise removal: the track's own noise floor, and how much this ffmpeg's filter delays sound. */
export interface NoiseMeasurement {
  /** RMS of the quietest stretches (dBFS); null or left out: not known, a usual room is assumed. */
  noiseFloorDb?: number | null;
  /** Samples (48 kHz) the filter holds sound back by; taken off again so nothing moves. */
  delaySamples?: number;
}

/** Most the noise is turned down (dB): enough to take a fan or hiss out of the way, never the voice with it. */
const NOISE_REDUCTION_DB = 12;
/**
 * afftdn's noise floor setting, from the measured one. It expects the level of the noise it
 * should treat as noise; measured on white, pink and low rumbling noise, 20 dB over the RMS of
 * the quiet stretches takes 9 to 12 dB off each, while a tone 10 dB above the noise loses under 1 dB.
 * Capped, so a track with no quiet stretch (someone talking throughout) isn't treated as noise.
 */
const NOISE_FLOOR_MARGIN_DB = 20;
const NOISE_FLOOR_MAX_DB = -25;
const NOISE_FLOOR_DEFAULT_DB = -50;
const DENOISE = "afftdn";

/**
 * Noise removal as an ffmpeg filter chain; "" when it's off. afftdn takes steady noise (fans,
 * hiss) out by its spectrum. Its noise floor comes from the track itself (`measureNoiseFloor`):
 * the filter's own tracking barely acts on real rooms. Some ffmpeg versions delay the sound by
 * a few ms in this filter (6.0: 25 ms), so that is measured (`filterDelaySamples`) and taken off.
 */
export function audioCleanFilters(filters: TrackFilters | undefined, measured: NoiseMeasurement = {}): string {
  if (!filters?.noiseRemoval) return "";
  const floor = measured.noiseFloorDb;
  const nf = floor === null || floor === undefined
    ? NOISE_FLOOR_DEFAULT_DB
    : Math.max(-80, Math.min(NOISE_FLOOR_MAX_DB, Math.round(floor + NOISE_FLOOR_MARGIN_DB)));
  const delay = Math.max(0, Math.round(measured.delaySamples ?? 0));
  return [
    // Room at the end for what the delay would otherwise push out.
    delay ? `apad=pad_len=${delay}` : "",
    `${DENOISE}=nr=${NOISE_REDUCTION_DB}:nf=${nf}`,
    delay ? `atrim=start_sample=${delay},asetpts=N/SR/TB` : "",
  ]
    .filter(Boolean)
    .join(",");
}

/**
 * The noise floor of one of our WAVs (16-bit mono): the RMS of its quietest tenth of 100 ms
 * windows, in dBFS. Digital silence (padding before a late start, a muted mic) doesn't count.
 * null when there is nothing to measure.
 */
export async function measureNoiseFloor(wavPath: string): Promise<number | null> {
  const WINDOW = 4800;
  const levels: number[] = [];
  let header = Buffer.alloc(0);
  let dataLeft = -1; // bytes of the data chunk still to read; -1 until its header is found
  let carry: Buffer | null = null;
  let sum = 0;
  let count = 0;
  for await (const piece of createReadStream(wavPath, { highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
    let buf = piece;
    if (dataLeft < 0) {
      // Walk the RIFF chunks to "data" (ffmpeg writes a LIST chunk first).
      header = Buffer.concat([header, piece]);
      if (header.length < 12 || header.subarray(0, 4).toString("latin1") !== "RIFF") {
        if (header.length >= 12) return null;
        continue;
      }
      let at = 12;
      while (at + 8 <= header.length && header.subarray(at, at + 4).toString("latin1") !== "data") at += 8 + header.readUInt32LE(at + 4);
      if (at + 8 > header.length) {
        if (header.length > 1 << 22) return null;
        continue;
      }
      dataLeft = header.readUInt32LE(at + 4);
      buf = header.subarray(at + 8);
    }
    if (carry) {
      buf = Buffer.concat([carry, buf]);
      carry = null;
    }
    if (buf.length > dataLeft) buf = buf.subarray(0, dataLeft);
    dataLeft -= buf.length - (buf.length % 2);
    if (buf.length % 2) carry = buf.subarray(buf.length - 1);
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const x = buf.readInt16LE(i);
      sum += x * x;
      if (++count === WINDOW) {
        const rms = Math.sqrt(sum / WINDOW);
        if (rms >= 1) levels.push(rms); // under one step of 16 bits: nothing was recorded there
        sum = 0;
        count = 0;
      }
    }
    if (dataLeft <= 0) break;
  }
  if (levels.length === 0) return null;
  levels.sort((a, b) => a - b);
  const quiet = levels[Math.floor(levels.length * 0.1)]!;
  return Math.round(200 * Math.log10(quiet / 32768)) / 10;
}

const filterDelays = new Map<string, Promise<number>>();

/**
 * How many samples (48 kHz) this ffmpeg's `filter` holds sound back by: a tone that starts at
 * 0.5 s goes through it, and where it starts in the output is compared with the input.
 * Measured once per ffmpeg and filter, since it depends on the version, not the recording.
 */
export function filterDelaySamples(ffmpeg: string, filter: string, workDir: string, timeoutMs?: number): Promise<number> {
  const key = `${ffmpeg}\u0000${filter}`;
  let known = filterDelays.get(key);
  if (!known) {
    known = (async () => {
      const ref = join(workDir, "delay-ref.raw");
      const out = join(workDir, "delay-out.raw");
      try {
        await run(
          ffmpeg,
          ["-y", "-hide_banner", "-nostdin", "-f", "lavfi", "-i", "aevalsrc='if(gte(t,0.5),0.5*sin(2*PI*1000*t),0)':s=48000:d=1",
            "-filter_complex", `[0:a]asplit[r][x];[x]${filter}[c]`,
            "-map", "[r]", "-c:a", "pcm_s16le", "-f", "s16le", ref, "-map", "[c]", "-c:a", "pcm_s16le", "-f", "s16le", out],
          { timeoutMs },
        );
        const onset = async (path: string) => {
          const buf = await readFile(path);
          for (let i = 0; i + 1 < buf.length; i += 2) if (Math.abs(buf.readInt16LE(i)) > 8192) return i / 2;
          return -1;
        };
        const [before, after] = [await onset(ref), await onset(out)];
        return before < 0 || after < before ? 0 : after - before;
      } finally {
        await Promise.all([rm(ref, { force: true }), rm(out, { force: true })]);
      }
    })();
    filterDelays.set(key, known);
    known.catch(() => filterDelays.delete(key));
  }
  return known;
}

/**
 * Loudness of a file's audio, measured the EBU R128 way by ffmpeg's loudnorm filter
 * (measurement only: its output is discarded).
 */
export async function measureLoudness(ffmpeg: string, path: string, timeoutMs?: number): Promise<LoudnessMeasurement> {
  const stderr = await run(
    ffmpeg,
    ["-hide_banner", "-nostdin", "-nostats", "-i", path, "-vn", "-af", "loudnorm=print_format=json", "-f", "null", "-"],
    { timeoutMs, stderr: true },
  );
  const json = /\{[^{}]*"input_i"[^{}]*\}/.exec(stderr)?.[0];
  if (!json) throw new Error("ffmpeg did not report loudness");
  const report = JSON.parse(json) as { input_i: string; input_tp: string };
  const num = (v: string) => {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : null; // "-inf" for silence
  };
  const integrated = num(report.input_i);
  return { integrated: integrated !== null && integrated > -70 ? integrated : null, truePeak: num(report.input_tp) };
}

/**
 * The one fixed gain (dB) that brings audio to the target: plain volume, no compression or
 * limiting, so it sounds exactly as recorded, only louder or quieter. Lower than the target
 * asks when the peaks would otherwise pass the ceiling; 0 for silence.
 */
export function loudnessGain(m: LoudnessMeasurement, target: LoudnessTarget): number {
  if (m.integrated === null) return 0;
  let gain = Math.min(target.lufs - m.integrated, target.maxBoostDb);
  if (m.truePeak !== null) gain = Math.min(gain, target.truePeakDb - m.truePeak);
  return Math.round(gain * 100) / 100;
}

/** A volume filter for the gain, or "" when it is too small to matter. */
const volumeFilter = (gainDb: number | undefined) => (gainDb && Math.abs(gainDb) >= 0.05 ? `volume=${gainDb}dB` : "");

/** Grid for n tiles in a 16:9 frame: 1 → 1×1, 2 → 2×1, 3–4 → 2×2, 5–9 → 3×3. */
export function gridLayout(n: number, width = 1920, height = 1080) {
  // Ten people are four across in three rows, so every tile keeps a camera's shape.
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  const rows = Math.ceil(n / cols);
  const even = (x: number) => Math.floor(x / 2) * 2;
  const tileW = even(width / cols);
  const tileH = even(Math.min(height / rows, (tileW * 9) / 16));
  const offsetX = Math.floor((width - cols * tileW) / 2);
  const offsetY = Math.floor((height - rows * tileH) / 2);
  return Array.from({ length: n }, (_, i) => ({
    x: offsetX + (i % cols) * tileW,
    y: offsetY + Math.floor(i / cols) * tileH,
    w: tileW,
    h: tileH,
  }));
}

// Bound speaker planning and graph size to at most 720 minimum-length shots.
const MAX_DIRECT_SPEAKER_MS = 30 * 60_000;

/** Camera layouts with separate microphones enter the shared graph. */
export async function canDirectCompose(tracks: TrackInput[], opts: PipelineOptions): Promise<boolean> {
  if (process.env.DIRECT_COMPOSITION !== "true" ||
      (opts.videoEncoder ?? "libx264") !== "libx264" || opts.videoHwaccel === "cuda" ||
      opts.videoQuality === "2160p" || opts.logoPath ||
      opts.loudness || opts.audioFormat === "flac" || opts.guestVideoOnly) return false;

  const recipes = buildOutputRecipes(tracks);
  const recipeByPiece = new Map(recipes.flatMap((recipe) => recipe.pieces.map((piece) => [piece, recipe] as const)));
  const participants = new Set(recipes.filter((recipe) => recipe.kind === "video").map((recipe) => recipe.participantId));
  if (participants.size < 1 || participants.size > 4) return false;

  // Count masks too. Reused input paths would require another decoder or explicit fan-out.
  const originals = tracks.map((track) => track.rawPath);
  for (const track of tracks) {
    const recipe = recipeByPiece.get(track)!;
    if (!participants.has(recipe.participantId)) return false;
    const effects = effectiveEffects(track);
    if (effects.mode === "legacy" && effects.inactiveMasks?.length) return false;
    const settings = effects.mode === "timeline" ? effects.spans.map((span) => span.filters) :
      effects.filters ? [effects.filters] : [];
    const masks = effects.mode === "timeline" ? effects.masks ?? [] : effects.mask ? [effects.mask] : [];
    if ((settings.length || masks.length) && recipe.kind !== "video") return false;
    if (settings.some((filter) => filter.noiseRemoval) ||
        (masks.length && !settings.some((filter) => filter.background === "blur"))) return false;
    originals.push(...masks.map((mask) => mask.rawPath));
  }
  if (originals.length > 12 || new Set(originals).size !== originals.length) return false;

  if (opts.combinedLayout === "speaker" && opts.durationMs > MAX_DIRECT_SPEAKER_MS) return false;

  // Pieces of one screen are aligned and lighten-blended like camera reconnects.
  if (recipes.some((recipe) => recipe.kind === "screen" &&
      screenIntervals(recipe.pieces, opts.durationMs).length !== recipe.pieces.length)) return false;

  try {
    for (const track of tracks) {
      const streams = await probeStreams(opts.ffprobe, track.rawPath, RAW_FORMATS, opts.timeoutMs);
      if (streams.length !== 1 || streams[0] !== (recipeByPiece.get(track)!.kind === "audio" ? "audio" : "video")) return false;
    }
  } catch (err) {
    if (err instanceof FfmpegError && !isStorageFailure(err)) return false;
    throw err;
  }
  return true;
}

function gridTile(tile: { w: number; h: number }, label = "", background = TILE_BG) {
  return `scale=${tile.w}:${tile.h}:force_original_aspect_ratio=decrease,` +
    `pad=${tile.w}:${tile.h}:(ow-iw)/2:(oh-ih)/2:color=${background},setsar=1${label}`;
}

function addTimedOverlay(
  filters: string[],
  canvas: string,
  input: string,
  { layer, slot, active, rect }: CombinedOverlay,
  picture?: string,
): string {
  const prefix = { speaker: "f", screen: "s", pip: "p" }[layer];
  const label = `${prefix}${slot}`;
  if (picture) {
    filters.push(`${input}${picture}[${label}]`);
    input = `[${label}]`;
  }
  const output = `c${label}`;
  const when = sumEnableTerms(active.map(([start, end]) => `between(t,${start},${end})`));
  filters.push(`[${canvas}]${input}overlay=x=${rect.x}:y=${rect.y}:shortest=0:enable='${when}'[${output}]`);
  return output;
}

const MONO_PCM = "aformat=sample_fmts=s16:sample_rates=48000:channel_layouts=mono";

interface DirectPictureContext {
  opts: PipelineOptions;
  inputCount: number;
  height: number;
  fps: string;
  filters: string[];
  maskInputs: string[];
  unfiltered: Map<string, TrackInput>;
  recordBlurFallback: (track: TrackInput, ranges: TimeRange[]) => void;
}

async function directPieces(
  recipe: OutputRecipe,
  inputs: Map<TrackInput, number>,
  picture: DirectPictureContext,
  checks: string[],
) {
  const { opts, filters } = picture;
  const audio = recipe.kind === "audio";
  const duration = sec(opts.durationMs);
  const { scale, pad } = pieceCanvas(recipe.kind === "screen" ? SCREEN_HEIGHT : videoTier(opts.videoQuality).height);
  const pieces: string[] = [];
  for (const piece of recipe.pieces) {
    const index = inputs.get(piece)!;
    // This branch observes one decoded frame before alignment can add black or silence.
    const check = `[seen${index}]`;
    checks.push("-map", check);
    filters.push(`[${index}:${audio ? "a" : "v"}]${audio ? "asplit" : "split"}[raw${index}][check${index}]`,
      `[check${index}]${audio ? "atrim=end_sample=1" : "trim=end_frame=1"}${check}`);
    const output = `[piece${index}]`;
    pieces.push(output);
    if (recipe.kind === "video") {
      const camera = await directCameraPicture(piece, index, picture, true);
      filters.push(`${camera}trim=duration=${duration}${output}`);
      continue;
    }
    const plan = planSourceAlignment({ ...piece, kind: recipe.kind }, true, picture.fps);
    const aligned = plan.video ? videoAlignmentFilters(plan, plan.video, recipe.kind === "screen") : audioAlignmentFilters(plan);
    const frame = audio ? `${MONO_PCM},atrim=duration=${duration}` :
      `${scale},${pad}${screenBlackout(plan.video?.blackFromMs)},format=yuv420p,trim=duration=${duration}`;
    filters.push(`[raw${index}]${aligned},${frame}${output}`);
  }
  const prefix = `merge${inputs.get(recipe.pieces[0]!)!}_`;
  if (!audio) return lightenVideo(pieces, filters, prefix);
  filters.push(`${mixTracks(pieces)}[${prefix}]`);
  return `[${prefix}]`;
}

async function directCameraPicture(
  track: TrackInput, index: number,
  { opts, inputCount, height, fps, filters, maskInputs, unfiltered, recordBlurFallback }: DirectPictureContext,
  multi = false,
): Promise<string> {
  const effects = effectiveEffects(track);
  const plan = planSourceAlignment({ ...track, kind: "video" }, multi, fps);
  const align = videoAlignmentFilters(plan, plan.video!, false);
  const look = effects.mode === "timeline" ? timedLookFilters(effects.spans, track.offsetMs) : videoLookFilters(effects.filters);
  const mirror = mirrorFilter(track, opts.durationMs);
  const canvas = pieceCanvas(height);
  const scale = multi ? canvas.scale : `scale=-2:${height}`;
  const frame = multi ? canvas.pad : "";
  const source = multi ? `[raw${index}]` : `[${index}:v]`;
  const { mask, timed, missed } = await cameraBlur(track, effects, { opts }, multi);
  if (missed && !unfiltered.has(track.participantId)) {
    unfiltered.set(track.participantId, track);
  }

  if (timed) recordBlurFallback(track, timed.fallback);
  const picture = { look, align, scale: multi ? `${scale}:force_divisible_by=2` : scale, frame, height, fps, mirror };
  const masks = timed?.masks ?? (mask ? [mask] : []);
  if (!masks.length && !timed?.uncovered.length) return `${source}${[look, align, scale, frame, mirror, "format=yuv420p"].filter(Boolean).join(",")},`;

  const blur = mask ? backgroundBlurGraph({ ...picture, maskOffsetMs: mask.offsetMs }) :
    timedBlurGraph({ ...picture, masks: timed!.masks, uncovered: timed!.uncovered, blurOffAt: timed!.blurOffAt });
  const firstMask = inputCount + maskInputs.length;
  maskInputs.push(...masks.map((entry) => entry.rawPath));
  // Keep the conventional blur graph's own pads local to this camera.
  const prefix = `fx${index}_`;
  filters.push(blur.replace(/\[(?:(\d+):v|(\w+))\]/g, (_, input, name) =>
    input === undefined ? `[${prefix}${name}]` : input === "0" ? source : `[${firstMask + Number(input) - 1}:v]`));
  return `[${prefix}v]`;
}

class FilterScriptStorageError extends FfmpegError {}

async function filterScriptProbe(ffmpeg: string, args: string[]): Promise<string> {
  try { return await run(ffmpeg, args, { timeoutMs: 10_000, maxOutputBytes: 1_000_000 }); }
  catch (err) {
    if (err instanceof FfmpegError && isStorageFailure(err)) throw new FilterScriptStorageError(err.message, err.stderrTail, err.exitCode);
    throw err;
  }
}

async function complexFilterArgs(graph: string, ffmpeg: string, script: string): Promise<string[]> {
  if (Buffer.byteLength(graph) <= 100_000) return ["-filter_complex", graph];
  await writeFile(script, graph);
  let legacy: string | undefined;
  try {
    const help = await filterScriptProbe(ffmpeg, ["-hide_banner", "-h", "long"]);
    legacy = help.match(/^\s*-filter_complex_script\b[^\n]*/m)?.[0];
  } catch (err) {
    if (!(err instanceof FfmpegError) || isStorageFailure(err)) throw err;
  }
  if (legacy) return [!/deprecated/i.test(legacy) ? "-filter_complex_script" : "-/filter_complex", script];
  const version = await filterScriptProbe(ffmpeg, ["-version"]);
  const major = version.match(/ffmpeg version\s+n?(\d+)/i)?.[1];
  return [major && Number(major) < 7 ? "-filter_complex_script" : "-/filter_complex", script];
}

async function renderDirect(tracks: TrackInput[], opts: PipelineOptions): Promise<OutputFile[]> {
  const workDir = await mkdtemp(join(opts.workDir, "direct-"));
  const duration = sec(opts.durationMs);
  const fps = rate(opts);
  const height = videoTier(opts.videoQuality).height;
  const timeoutMs = opts.timeoutMs ?? Math.max(120_000, opts.durationMs * 10);
  const cpuFraction = Math.min(16, (opts.availableParallelism ?? availableParallelism)()) / 16;
  const decodeThreads = String(Math.max(1, Math.floor(4 * cpuFraction)));
  const encodeThreads = String(Math.max(1, Math.floor(6 * cpuFraction)));
  const recipes = buildOutputRecipes(tracks);
  const participants = [...new Set(recipes.map((recipe) => recipe.participantId))];
  const tiles = gridLayout(participants.length);
  const filters: string[] = [];
  const voices: string[] = [];
  const mappings: string[] = [];
  const outputs: OutputFile[] = [];
  const recipeByPiece = new Map(recipes.flatMap((recipe) => recipe.pieces.map((piece) => [piece, recipe] as const)));
  const sharers = new Set(recipes.filter((recipe) => recipe.kind === "screen").map((recipe) => recipe.participantId));
  const overlayInputs = new Map<string, string>();
  const checks: string[] = [];
  const maskInputs: string[] = [];
  const unfiltered = new Map<string, TrackInput>();
  const blurFallback = blurFallbackNotices(opts);
  const reconnect = recipes.some((recipe) => recipe.mergePieces) || tracks.some((track) =>
    track.hasGaps || (recipeByPiece.get(track)!.kind === "video" && (track.endOffsetMs ?? opts.durationMs) < opts.durationMs));
  try {
    const { font, wide } = await labelFonts(opts.nameLabels === false ? null : opts.font);
    const stagedAudio = new Map<string, string>();
    if (opts.combinedLayout === "speaker" && participants.length >= 2) {
      // The speech pass reads the same aligned WAVs as conventional. Use those WAVs as
      // inputs to the final mix too, so original microphones are only decoded here.
      for (const [i, recipe] of recipes.entries()) {
        if (recipe.kind !== "audio") continue;
        const path = join(workDir, `track-${i}.wav`);
        const ctx = { opts, duration, timeoutMs, encoder: "libx264" } as const;
        if (recipe.mergePieces) await renderAndMergePieces(recipe, path, workDir, ctx);
        else await renderPiece(recipe.pieces[0]!, path, { ...ctx, multi: false });
        stagedAudio.set(recipe.participantId, path);
      }
    }
    const shots = stagedAudio.size
      ? await planSpeakerShots(opts, participants, new Set(participants), (id) => stagedAudio.get(id), timeoutMs)
      : [];
    throwIfCancelled();
    const speakers = new Set(shots.map((shot) => shot.id));
    const graphTracks = tracks.filter((track) => {
      const recipe = recipeByPiece.get(track)!;
      return recipe.kind !== "audio" || !stagedAudio.has(recipe.participantId) || recipe.pieces[0] === track;
    });
    const inputs = new Map(graphTracks.map((track, i) => [track, i]));
    const pictureContext = { opts, inputCount: inputs.size, height, fps, filters, maskInputs, unfiltered, recordBlurFallback: blurFallback.record };
    for (const [i, recipe] of recipes.entries()) {
      const track = recipe.pieces[0]!;
      const audio = recipe.kind === "audio";
      const screen = recipe.kind === "screen";
      const path = join(workDir, `track-${i}.${audio ? "wav" : "mp4"}`);
      const staged = audio && stagedAudio.has(recipe.participantId);
      const source = staged ? "" : recipe.mergePieces ? await directPieces(recipe, inputs, pictureContext, checks) :
        `[${inputs.get(track)!}:${audio ? "a" : "v"}]${alignmentFilters(audio ? "audio" : "video", track.offsetMs, "clone", track.hasGaps, fps)},`;
      if (staged) {
        voices.push(`[${inputs.get(track)!}:a]`);
      } else if (audio) {
        // The individual WAV is mono PCM16. Mix the same quantized samples in the composite.
        filters.push(`${source}${MONO_PCM},atrim=duration=${duration},asplit[a${i}][voice${i}]`);
        voices.push(`[voice${i}]`);
        mappings.push("-map", `[a${i}]`, "-t", duration, "-c:a", "pcm_s16le", path);
      } else {
        if (screen) {
          // The screen export and full-frame overlay share the already normalized picture.
          const overlay = `[share${i}]`;
          filters.push(`${source}split[v${i}]${overlay}`);
          overlayInputs.set(`screen:${path}`, overlay);
        } else {
          const tileIndex = participants.indexOf(recipe.participantId);
          const tile = tiles[tileIndex]!;
          let label = "";
          if (font) {
            const name = recipes.find((source) => source.participantId === recipe.participantId)!.pieces[0]!.participantName;
            label = await nameLabel(fontForName(name, font, wide), name, tile, false, join(workDir, `label-${tileIndex}.txt`));
          }
          const pip = sharers.has(recipe.participantId) ? `[pip${i}]` : "";
          const full = speakers.has(recipe.participantId) ? `[full${i}]` : "";
          if (pip) overlayInputs.set(`pip:${path}`, pip);
          if (full) overlayInputs.set(`speaker:${path}`, full);
          const splitCount = 2 + Number(!!pip) + Number(!!full);
          const picture = recipe.mergePieces ? source :
            await directCameraPicture(track, inputs.get(track)!, pictureContext);
          filters.push(`${picture}trim=duration=${duration},split${splitCount > 2 ? `=${splitCount}` : ""}[v${i}][tile${i}]${pip}${full}`,
            `[tile${i}]${gridTile(tile, label)}[t${tileIndex}]`);
        }
        mappings.push("-map", `[v${i}]`, "-t", duration, ...cappedVideo(screen ? SCREEN_HEIGHT : height, "libx264"),
          "-threads:v", encodeThreads, "-r", fps, "-movflags", "+faststart", path);
      }
      outputs.push({ kind: recipe.kind, path, participantId: recipe.participantId, trackId: track.trackId,
        fileName: recipe.fileName, contentType: recipe.contentType, durationMs: null,
        ...(screen && { intervals: screenIntervals(recipe.pieces, opts.durationMs) }) });
    }
    const { x, y } = tiles[0]!;
    const layout = tiles.map((tile) => `${tile.x - x}_${tile.y - y}`).join("|");
    const stack = tiles.length === 1 ? "[t0]null" :
      `${tiles.map((_, i) => `[t${i}]`).join("")}xstack=inputs=${tiles.length}:layout=${layout}:fill=black`;
    filters.push(`${stack},pad=1920:1080:${x}:${y}:black[canvas]`);
    let canvas = "canvas";
    for (const overlay of combinedOverlays(shots, outputs, PIP)) {
      const { layer, slot, rect, source } = overlay;
      let label = "";
      if (layer === "speaker" && font) {
        const name = tracks.find((track) => track.participantId === source.participantId)!.participantName;
        label = await nameLabel(fontForName(name, font, wide), name, rect, false, join(workDir, `label-full-${slot}.txt`));
      }
      canvas = addTimedOverlay(filters, canvas, overlayInputs.get(`${layer}:${source.path}`)!, overlay,
        layer === "screen" ? undefined : gridTile(rect, label));
    }
    if (voices.length) {
      filters.push(voices.length === 1 ? `${voices[0]}anull[a]` :
        `${mixTracks(voices)}[a]`);
    }
    const path = join(workDir, "combined.mp4");
    outputs.push({ kind: "combined", path, fileName: "Combined.mp4", contentType: "video/mp4", durationMs: null });
    let done = 0;
    const progress = () => opts.onProgress?.({ done, total: outputs.length, current: "Individual files and side-by-side video" });
    progress();
    await run(opts.ffmpeg, [
      "-y", "-hide_banner", "-nostdin", "-filter_complex_threads", "1",
      // Truncated packets can exit 0 at the default error rate. Strict decoding and the
      // empty-stream guard leave both damage concealment and skips to conventional rendering.
      ...(reconnect || maskInputs.length ? ["-xerror", "-abort_on", "empty_output_stream"] : []),
      ...graphTracks.flatMap((track) => {
        const recipe = recipeByPiece.get(track)!;
        const wav = recipe.kind === "audio" && stagedAudio.get(recipe.participantId);
        return wav ? ["-i", wav] :
          [...RAW_INPUT_FLAGS, ...(recipe.kind !== "audio" ? ["-threads", decodeThreads] : []), "-i", track.rawPath];
      }),
      ...maskInputs.flatMap((path) => [...RAW_INPUT_FLAGS, "-threads", decodeThreads, "-i", path]),
      ...await complexFilterArgs(filters.join(";"), opts.ffmpeg, join(workDir, "combined-filter.txt")), ...mappings,
      "-map", `[${canvas}]`, ...(voices.length ? ["-map", "[a]", ...AAC_ARGS] : []),
      "-t", duration, ...h264Args("libx264", 23), "-threads:v", encodeThreads, "-r", fps,
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", path,
      ...(checks.length ? [...checks, "-f", "null", "-"] : []),
    ], {
      timeoutMs,
      watchProgress: true,
      onOutputTime: (time) => {
        const next = Math.min(outputs.length - 1, Math.floor(time * outputs.length / (opts.durationMs * 1000)));
        if (next <= done) return;
        done = next;
        progress();
      },
      outputPaths: outputs.filter((output) => output.kind !== "audio" || !stagedAudio.has(output.participantId!))
        .map((output) => output.path),
    });
    for (const output of outputs) output.durationMs = await probeDurationMs(opts.ffprobe, output.path, opts.timeoutMs);
    for (const track of unfiltered.values()) opts.onFilterFailed?.({ participantId: track.participantId, name: track.participantName, kind: "video" });
    blurFallback.report(outputs);
    return outputs;
  } catch (err) {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (cleanup) {
      if (!(err instanceof CancelledError)) {
        throw new AggregateError([err, cleanup], "Direct composition failed and scratch cleanup failed");
      }
      (err.cleanupErrors ??= []).push(cleanup);
    }
    throw err;
  }
}

/**
 * Render every downloadable file for one recording:
 * per participant a WAV of their audio track and an MP4 of their camera track, plus one
 * combined grid video with everyone's audio mixed (a mixed WAV when nobody had a camera on).
 * All aligned to the moment Record was pressed.
 */
export async function renderRecording(tracks: TrackInput[], opts: PipelineOptions): Promise<OutputFile[]> {
  await mkdir(opts.workDir, { recursive: true });
  const requested = opts.videoEncoder ?? "libx264";
  let conventionalOpts = opts;
  if (await canDirectCompose(tracks, opts)) {
    const startedAt = performance.now();
    let outputs: OutputFile[] | undefined;
    try {
      outputs = await renderDirect(tracks, opts);
    } catch (err) {
      if (!(err instanceof FfmpegError) || err instanceof FilterScriptStorageError) throw err;
      throwIfCancelled();
      const event: DirectCompositionFallback = {
        // Keep the reason prefix recognized by the qualification runner's warning classifier.
        event: "direct_composition_fallback", reason: `Direct composition failed: ${err.message}`,
        ffmpegExitCode: err.exitCode, elapsedMs: Math.round(performance.now() - startedAt),
      };
      if (opts.onDirectCompositionFallback) opts.onDirectCompositionFallback(event);
      else console.warn(JSON.stringify(event));
      conventionalOpts = { ...opts, workDir: await mkdtemp(join(opts.workDir, "conventional-")) };
    }
    if (outputs) {
      reportVideoEncoder(outputs, opts, { requested, actual: "libx264" });
      return outputs;
    }
  }
  let fallback: VideoEncoderResult["fallback"];
  if (requested === "h264_nvenc" && tracks.some((track) => track.kind !== "audio")) {
    if (await canEncodeNvenc(opts.ffmpeg)) {
      const workDir = await mkdtemp(join(opts.workDir, "nvenc-"));
      const skipped: SkippedTrack[] = [];
      const unfiltered: FilterFailure[] = [];
      let outputs: OutputFile[] | undefined;
      try {
        // Don't publish callbacks or files from an abandoned attempt.
        outputs = await renderWithEncoder(tracks, {
          ...opts, workDir, onSkipped: (s) => skipped.push(s), onFilterFailed: (f) => unfiltered.push(f),
        }, requested);
      } catch (err) {
        await rm(workDir, { recursive: true, force: true });
        if (!(err instanceof VideoEncodeError)) throw err;
        fallback = "encode_failed";
      }
      if (outputs) {
        for (const s of skipped) opts.onSkipped?.(s);
        for (const f of unfiltered) opts.onFilterFailed?.(f);
        reportVideoEncoder(outputs, opts, { requested, actual: requested });
        return outputs;
      }
    } else {
      fallback = "probe_failed";
    }
  }
  let outputs: OutputFile[];
  try {
    outputs = await renderWithEncoder(tracks, conventionalOpts, "libx264");
  } catch (err) {
    if (conventionalOpts !== opts) await rm(conventionalOpts.workDir, { recursive: true, force: true });
    throw err;
  }
  reportVideoEncoder(outputs, opts, { requested, actual: "libx264", ...(fallback && { fallback }) });
  return outputs;
}

function reportVideoEncoder(outputs: OutputFile[], opts: PipelineOptions, result: VideoEncoderResult) {
  if (outputs.some((output) => output.contentType.startsWith("video/"))) opts.onVideoEncoder?.(result);
}

async function renderWithEncoder(tracks: TrackInput[], opts: PipelineOptions, encoder: VideoEncoder): Promise<OutputFile[]> {
  const timeoutMs = opts.timeoutMs ?? Math.max(120_000, opts.durationMs * 10);
  const duration = sec(opts.durationMs);
  const names = uniqueNames(tracks);
  // Each person's gain comes from their WAV and also applies to the sound in their video,
  // so audio files are rendered first; outputs keep the tracks' order.
  const gains = new Map<string, number>();
  // Likewise the noise floor measured on a person's WAV serves the sound in their video (the same microphone).
  const floors = new Map<string, number | null>();
  const unfiltered = new Set<string>();
  const filterFailed = (t: TrackInput) => {
    const key = `${t.participantId}\u0000${t.kind}`;
    if (unfiltered.has(key)) return;
    unfiltered.add(key);
    opts.onFilterFailed?.({ participantId: t.participantId, name: t.participantName, kind: t.kind === "audio" ? "audio" : "video" });
  };
  const blurFallback = blurFallbackNotices(opts);
  const shared = { opts, encoder, duration, timeoutMs, filterFailed, recordBlurFallback: blurFallback.record };
  const recipes = buildOutputRecipes(tracks);
  const groups = recipes.map((recipe) => recipe.pieces);
  const recipeForGroup = new Map(recipes.map((recipe) => [recipe.pieces, recipe]));
  const byGroup = new Map<TrackInput[], OutputFile[]>();
  let firstFailure: FfmpegError | undefined;
  const skip = (t: TrackInput, err: FfmpegError) => {
    if (isStorageFailure(err)) throw err;
    firstFailure ??= err;
    opts.onSkipped?.({ trackId: t.trackId, participantId: t.participantId, participantName: t.participantName, kind: t.kind, reason: failureReason(err) });
  };
  const ORDER = { audio: 0, video: 1, screen: 2 } as const;
  const audioFirst = [...groups].sort((a, b) => ORDER[recipeForGroup.get(a)!.kind] - ORDER[recipeForGroup.get(b)!.kind]);

  // One file per person per kind. A person can have several tracks of a kind when they
  // rejoined during the recording (tab crash, reload): those pieces are merged in place.
  for (const [i, pieces] of audioFirst.entries()) {
    const recipe = recipeForGroup.get(pieces)!;
    const first = { ...pieces[0]!, kind: recipe.kind, participantId: recipe.participantId };
    const base = names.get(first.trackId)!;
    opts.onProgress?.({ done: i, total: groups.length + 1, current: `${base}'s ${recipe.kind}` });
    const ext = recipe.kind === "audio" ? "wav" : "mp4";
    const path = join(opts.workDir, `${first.trackId}.${ext}`);
    const gainDb = recipe.kind === "video" ? gains.get(recipe.participantId) : undefined;
    // In a 4K studio a person's video keeps their camera's size: the tallest of their pieces.
    // A shared screen is always a Full HD frame: windows come in every shape.
    const isScreen = recipe.kind === "screen";
    const videoHeight = isScreen ? SCREEN_HEIGHT : recipe.kind === "video" ? await personVideoHeight(pieces, opts) : undefined;
    const ctx = { ...shared, videoHeight };
    let hasAudio: boolean;
    try {
      // A screen goes the way of pieces even when it is one: black before and after it was shared.
      if (!recipe.mergePieces) {
        hasAudio = await renderPiece(first, path, { ...ctx, multi: false, gainDb, noiseFloorDb: floors.get(recipe.participantId) });
      } else {
        const merged = await renderAndMergePieces(recipe, path, opts.workDir,
          { ...ctx, gainDb, noiseFloorDb: floors.get(recipe.participantId) }, skip);
        if (merged === undefined) continue;
        hasAudio = merged;
      }
    } catch (err) {
      if (!(err instanceof FfmpegError)) throw err;
      skip(first, err);
      continue;
    }
    const durationMs = await probeDurationMs(opts.ffprobe, path, opts.timeoutMs);
    // A camera render can succeed without a video stream, including when its input is audio-only.
    let streams: string[] | undefined;
    if (recipe.kind === "video") {
      try { streams = await probeStreams(opts.ffprobe, path, undefined, opts.timeoutMs); }
      catch (err) {
        if (!(err instanceof FfmpegError) || isStorageFailure(err)) throw err;
        // Keep the successfully rendered file if its stream probe is unavailable.
      }
    }
    if (streams && !streams.includes("video")) {
      skip(first, new FfmpegError("Camera render contains no video stream", ""));
      await rm(path, { force: true });
      continue;
    }
    const output: OutputFile = {
      kind: recipe.kind,
      trackId: first.trackId,
      participantId: recipe.participantId,
      path,
      fileName: recipe.fileName,
      contentType: recipe.contentType,
      durationMs,
      ...(isScreen && { intervals: screenIntervals(pieces, opts.durationMs) }),
    };
    const files = [output];
    // Noise removal comes before levelling, so the gain is worked out on the cleaned sound.
    // The aligned sound as recorded stays, as a second file, exactly as it would be without filters.
    // Switched on and off during the recording: cleaned only while it was on.
    const firstEffects = effectiveEffects(first);
    const cleanRanges = recipe.kind === "audio" && firstEffects.mode === "timeline" ? spanRanges(firstEffects.spans, (f) => f.noiseRemoval, opts.durationMs) : [];
    const legacyClean = pieces.map(effectiveEffects).find((effects) => effects.mode === "legacy" && !effects.emptySpans && effects.filters?.noiseRemoval);
    const cleaned = recipe.kind !== "audio" ? undefined : cleanRanges.length ? { ...NO_FILTERS, noiseRemoval: true } : legacyClean?.mode === "legacy" ? legacyClean.filters : undefined;
    if (cleaned) {
      const originalPath = join(opts.workDir, `${first.trackId}.original.wav`);
      await rename(path, originalPath);
      try {
        const noiseFloorDb = await measureNoiseFloor(originalPath);
        floors.set(recipe.participantId, noiseFloorDb);
        const whole = audioCleanFilters(cleaned, { noiseFloorDb, delaySamples: await denoiseDelay(ctx) });
        const clean = cleanRanges.length ? timedCleanFilters(whole, cleanRanges) : whole;
        await run(
          opts.ffmpeg,
          ["-y", "-hide_banner", "-nostdin", "-i", originalPath, "-af", `${clean},apad`, "-t", duration, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", path],
          { timeoutMs },
        );
        const cleanedDurationMs = await probeDurationMs(opts.ffprobe, path, opts.timeoutMs);
        files.push({ ...output, path: originalPath, fileName: `${base} - audio (original).wav`, original: true });
        output.durationMs = cleanedDurationMs;
      } catch (err) {
        if (!(err instanceof FfmpegError) || isStorageFailure(err)) throw err;
        // A filter must never cost someone their file: it stays as recorded, and the host is told.
        await rename(originalPath, path);
        filterFailed(first);
      }
    }
    if (opts.loudness && recipe.kind === "audio") {
      output.gainDb = await levelWav(path, opts.loudness, shared);
      gains.set(recipe.participantId, output.gainDb);
    } else if (gainDb !== undefined && hasAudio) {
      output.gainDb = gainDb;
    }
    byGroup.set(pieces, files);
  }
  const outputs = groups.flatMap((g) => byGroup.get(g) ?? []);
  // Nothing readable at all: more likely the machine than the media, so the job fails and retries.
  if (outputs.length === 0) throw firstFailure ?? new Error("No tracks to render");

  if (opts.guestVideoOnly) {
    blurFallback.report(outputs);
    return outputs.filter((o) => o.kind === "video");
  }

  const hasVideo = outputs.some((o) => o.kind === "video" || o.kind === "screen");
  opts.onProgress?.({ done: groups.length, total: groups.length + 1, current: hasVideo ? "Side-by-side video" : "Everyone, mixed" });
  // Only people with a file get a tile. The combined export is required for publication.
  const recipeByPiece = new Map(recipes.flatMap((recipe) => recipe.pieces.map((piece) => [piece, recipe] as const)));
  const rendered = tracks.map((track) => {
    const recipe = recipeByPiece.get(track)!;
    return { ...track, participantId: recipe.participantId, kind: recipe.kind };
  }).filter((track) => outputs.some((output) => output.participantId === track.participantId));
  outputs.push(await renderCombined(rendered, outputs, opts, timeoutMs, encoder));
  // FLAC last, from the finished WAVs: alignment and levelling are done once, the same either way.
  if (opts.audioFormat === "flac") {
    for (const o of outputs) if (o.contentType === "audio/wav") await toFlac(o, opts, timeoutMs);
  }
  blurFallback.report(outputs);
  return outputs;
}

const failureReason = (err: FfmpegError) => `${err.message}: ${err.stderrTail.split("\n").slice(-3).join(" ")}`;

/** Replace a finished WAV output with the same sound as FLAC (lossless). */
async function toFlac(o: OutputFile, opts: PipelineOptions, timeoutMs: number) {
  const path = o.path.replace(/\.wav$/, ".flac");
  await run(opts.ffmpeg, ["-y", "-hide_banner", "-nostdin", "-i", o.path, "-c:a", "flac", "-compression_level", "8", path], { timeoutMs });
  await rm(o.path, { force: true });
  o.path = path;
  o.fileName = o.fileName.replace(/\.wav$/, ".flac");
  o.contentType = "audio/flac";
  o.durationMs = await probeDurationMs(opts.ffprobe, path, opts.timeoutMs);
}

interface RenderContext {
  opts: PipelineOptions;
  encoder: VideoEncoder;
  duration: string;
  timeoutMs: number;
  /** Volume change for the sound (a person's levelling gain, applied to their video). */
  gainDb?: number;
  /** The person's noise floor, measured on their WAV, for noise removal on their video's sound. */
  noiseFloorDb?: number | null;
  /** This track's file is as recorded, because its filters couldn't be run. */
  filterFailed?: (track: TrackInput) => void;
  recordBlurFallback?: (track: TrackInput, ranges: TimeRange[]) => void;
  /** The height this person's video is made at (see PipelineOptions.videoQuality). Unset: the studio's own. */
  videoHeight?: VideoHeight;
}

/**
 * The height a person's video is made at. 720p and 1080p studios: the studio's. A 4K studio: the
 * tier of the tallest picture among their pieces, so nothing is upscaled past what the camera
 * gave. A piece that can't be probed counts for nothing here (it is skipped or fails later).
 */
async function personVideoHeight(pieces: TrackInput[], opts: PipelineOptions): Promise<VideoHeight> {
  const top = videoTier(opts.videoQuality).height;
  if (top <= 1080) return top;
  let tallest = 0;
  for (const piece of pieces) tallest = Math.max(tallest, (await probeVideoHeight(opts.ffprobe, piece.rawPath, RAW_FORMATS, opts.timeoutMs).catch((err: unknown) => { if (isStorageFailure(err)) throw err; return null; })) ?? 0);
  return videoTier(opts.videoQuality, tallest || 1080).height;
}

/** How far this ffmpeg's noise removal delays sound (measured once). */
const denoiseDelay = ({ opts, timeoutMs }: RenderContext) => filterDelaySamples(opts.ffmpeg, `${DENOISE}=nr=${NOISE_REDUCTION_DB}:nf=${NOISE_FLOOR_DEFAULT_DB}`, opts.workDir, timeoutMs);

/** Measure a rendered WAV and rewrite it at the target loudness. Returns the gain applied. */
async function levelWav(path: string, target: LoudnessTarget, { opts, duration, timeoutMs }: RenderContext) {
  const gainDb = loudnessGain(await measureLoudness(opts.ffmpeg, path, timeoutMs), target);
  const volume = volumeFilter(gainDb);
  if (!volume) return 0;
  const levelled = `${path}.levelled.wav`;
  await run(
    opts.ffmpeg,
    ["-y", "-hide_banner", "-nostdin", "-i", path, "-af", volume, "-t", duration, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", levelled],
    { timeoutMs },
  );
  await rename(levelled, path);
  return gainDb;
}

/**
 * Render one track onto the recording timeline. Returns whether it had audio.
 * `multi`: it's one piece of several for the same person, so pad with black rather than
 * freezing the last frame, and use a fixed 16:9 frame so the pieces can be merged.
 */
async function renderPiece(track: TrackInput, path: string, ctx: RenderContext & { multi: boolean }): Promise<boolean> {
  const { opts, duration, timeoutMs, multi, gainDb } = ctx;
  const plan = planSourceAlignment(track, multi, rate(opts));
  const audioAlign = audioAlignmentFilters(plan);
  const video = plan.video;
  if (!video) {
    await run(
      opts.ffmpeg,
      [...INPUT_FLAGS, "-i", track.rawPath, "-vn", "-af", audioAlign,
        "-t", duration, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", path],
      { timeoutMs },
    );
    return true;
  }
  const hasAudio = (await probeStreams(opts.ffprobe, track.rawPath, RAW_FORMATS, opts.timeoutMs)).includes("audio");
  // The look goes on the camera's own frames, before alignment: the black that fills a late
  // start or the gap between pieces has to stay black (brightness would turn it grey, and
  // merging pieces relies on it). Noise removal: on the aligned sound, like the person's WAV.
  // Filters that changed during the recording apply stretch by stretch; one choice, to the whole file.
  const effects = effectiveEffects(track);
  const spans = effects.mode === "timeline" ? effects.spans : null;
  const look = effects.mode === "timeline" ? timedLookFilters(effects.spans, track.offsetMs) : videoLookFilters(effects.filters);
  const h = ctx.videoHeight ?? videoTier(opts.videoQuality).height;
  const { scale, pad } = pieceCanvas(h);
  const frame = multi ? `${scale},${pad}` : `scale=-2:${h}`;
  const isScreen = track.kind === "screen";
  const shareEnd = screenBlackout(video.blackFromMs);
  const align = videoAlignmentFilters(plan, video, isScreen);
  const { mask, timed: timedBlur, missed } = await cameraBlur(track, effects, ctx, multi);
  const mirror = isScreen ? "" : mirrorFilter(track, opts.durationMs);
  const cleanRanges = spans ? spanRanges(spans, (f) => f.noiseRemoval, opts.durationMs) : [];
  const wantsClean = effects.mode === "timeline" ? cleanRanges.length > 0 : !!effects.filters?.noiseRemoval;
  try {
    let clean = "";
    if (hasAudio && wantsClean) {
      let noiseFloorDb = ctx.noiseFloorDb;
      if (noiseFloorDb === undefined) {
        // No WAV of theirs to go by (the camera track carries the only sound): measure this track's.
        const sound = `${path}.sound.wav`;
        try {
          await run(
            opts.ffmpeg,
            [...INPUT_FLAGS, "-i", track.rawPath, "-vn", "-af", audioAlign,
              "-t", duration, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", sound],
            { timeoutMs },
          );
          noiseFloorDb = await measureNoiseFloor(sound);
        } finally {
          await rm(sound, { force: true });
        }
      }
      clean = audioCleanFilters(effects.mode === "timeline" ? { ...NO_FILTERS, noiseRemoval: true } : effects.filters, { noiseFloorDb, delaySamples: await denoiseDelay(ctx) });
      if (spans) clean = timedCleanFilters(clean, cleanRanges);
    }
    const picture = timedBlur && (timedBlur.masks.length || timedBlur.uncovered.length)
      ? [...timedBlur.masks.flatMap((m) => [...RAW_INPUT_FLAGS, "-i", m.rawPath]),
          ...await complexFilterArgs(timedBlurGraph({
            look, align, height: h, fps: video.fps, mirror,
            masks: timedBlur.masks,
            uncovered: timedBlur.uncovered,
            blurOffAt: timedBlur.blurOffAt,
            scale: multi ? `${scale}:force_divisible_by=2` : frame,
            frame: multi ? pad : "",
          }), opts.ffmpeg, `${path}.filter.txt`),
          "-map", "[v]", ...(hasAudio ? ["-map", "0:a:0"] : [])]
      : mask
      ? [...RAW_INPUT_FLAGS, "-i", mask.rawPath,
          "-filter_complex", backgroundBlurGraph({
            look, align, height: h, maskOffsetMs: mask.offsetMs, fps: video.fps, mirror,
            // An even size before the padding, for the colour planes of the mask.
            scale: multi ? `${scale}:force_divisible_by=2` : frame,
            frame: multi ? pad : "",
          }),
          "-map", "[v]", ...(hasAudio ? ["-map", "0:a:0"] : [])]
      : ["-vf", `${look ? `${look},` : ""}${align},${frame}${shareEnd}${mirror ? `,${mirror}` : ""},format=yuv420p`];
    // Keep the short-lived, near-lossless intermediates on the established x264 profile.
    const encoder = multi ? "libx264" : ctx.encoder;
    await runVideo(
      opts.ffmpeg,
      [...INPUT_FLAGS, "-i", track.rawPath,
        ...picture,
        ...(hasAudio ? ["-af", [audioAlign, clean, volumeFilter(gainDb)].filter(Boolean).join(","), ...(multi ? ["-c:a", "pcm_s16le"] : AAC_ARGS)] : ["-an"]),
        // A piece of several is an intermediate (merged next), so it stays near-lossless and uncapped.
        "-t", duration, ...(multi ? h264Args(encoder, 16) : cappedVideo(h, encoder)), "-r", video.fps,
        ...(multi ? ["-f", "mov"] : ["-movflags", "+faststart"]), path],
      encoder, timeoutMs,
    );
  } catch (err) {
    if (!(err instanceof FfmpegError) || isStorageFailure(err)) throw err;
    // Retry without a damaged mask input. A known upload gap still requires blur
    // on retry, even if that means skipping a piece whose blur graph cannot render.
    if (mask) return renderPiece({ ...track, mask: undefined }, path, ctx);
    if (timedBlur?.masks.length) return renderPiece({ ...track, masks: undefined }, path, ctx);
    if (track.blurForMissingMask && timedBlur?.uncovered.length) throw err;
    if (!(look || wantsClean || mirror)) throw err;
    const rendered = await renderPiece({ ...track, filters: undefined, filterSpans: undefined, masks: undefined }, path, ctx);
    // Only now: had it failed again, the track is unreadable (skipped), not the filters.
    ctx.filterFailed?.(track);
    return rendered;
  }
  if (missed) ctx.filterFailed?.(track);
  if (timedBlur) ctx.recordBlurFallback?.(track, timedBlur.fallback);
  return hasAudio;
}

function blurFallbackNotices(opts: PipelineOptions) {
  const byPerson = new Map<string, { name: string; ranges: TimeRange[] }>();
  return {
    record(track: TrackInput, ranges: TimeRange[]) {
      if (!ranges.length || !opts.onFilterFailed) return;
      const person = byPerson.get(track.participantId) ?? { name: track.participantName, ranges: [] };
      person.ranges.push(...ranges);
      byPerson.set(track.participantId, person);
    },
    report(outputs: OutputFile[]) {
      for (const [participantId, { name, ranges }] of byPerson) {
        if (!outputs.some((o) => o.kind === "video" && o.participantId === participantId)) continue;
        const blurFallbackMs = mergeTimeRanges(ranges).reduce((sum, [a, b]) => sum + b - a, 0);
        if (blurFallbackMs > 5000) opts.onFilterFailed?.({ participantId, name, kind: "video", blurFallbackMs });
      }
    },
  };
}

async function cameraBlur(track: TrackInput, effects: EffectiveEffects, ctx: Pick<RenderContext, "opts">, multi: boolean) {
  if (effects.mode === "timeline") {
    const timed = effects.spans.some((span) => span.filters.background === "blur")
      ? await timedMasks(track, effects.spans, effects.masks, ctx, multi) : null;
    return { mask: null, timed, missed: timed?.missed ?? false };
  }
  if (effects.filters?.background !== "blur") return { mask: null, timed: null, missed: false };
  if (track.blurForMissingMask) {
    const timed = await timedMasks(track, [{ fromMs: 0, toMs: null, filters: effects.filters }], undefined, ctx, multi);
    return { mask: null, timed, missed: false };
  }
  const mask = await usableMask(track, effects.mask, ctx);
  return { mask, timed: null, missed: !mask };
}

/**
 * Intersect masks with the camera's blur-on stretches. Usable mask coverage or a known
 * upload gap enables whole-frame fallback for uncovered time.
 */
async function timedMasks(track: TrackInput, spans: FilterSpan[], selectedMasks: MaskInput[] | undefined, { opts }: Pick<RenderContext, "opts">, multi: boolean) {
  const videoStart = Math.max(0, track.offsetMs);
  const videoEnd = Math.min(track.endOffsetMs ?? opts.durationMs, opts.durationMs);
  const blurOn = spanRanges(spans, (f) => f.background === "blur", opts.durationMs);
  // Alignment can show camera pixels after the reported end, including a cloned
  // tail for a lone camera. Keep a known upload gap protected through that tail.
  const blurEnd = track.blurForMissingMask ? opts.durationMs : videoEnd;
  const wanted = blurOn
    .map(([a, b]): [number, number] => [Math.max(a, videoStart), Math.min(b, blurEnd)])
    .filter(([a, b]) => b > a);
  const masks: Array<TimedMask & { rawPath: string; sourceRange: TimeRange; gaps: TimeRange[] }> = [];
  for (const mask of selectedMasks ?? []) {
    let times: number[];
    try {
      times = await probeFrameTimesMs(opts.ffprobe, mask.rawPath, RAW_FORMATS, opts.timeoutMs);
    } catch (err) {
      if (!(err instanceof FfmpegError) || isStorageFailure(err)) throw err;
      continue;
    }
    if (times.length < 2) continue;
    const from = mask.offsetMs + times[0]!;
    const to = mask.offsetMs + times.at(-1)!;
    const ranges: TimeRange[] = [];
    for (const [a, b] of wanted) {
      const start = from - a <= MASK_MAX_GAP_MS ? a : from;
      const end = b - to <= MASK_MAX_GAP_MS ? b : to;
      if (end > start && start < b && end > a) ranges.push([Math.max(a, start), Math.min(b, end)]);
    }
    if (ranges.length === 0) continue;
    const gaps: Array<[number, number]> = [];
    for (let i = 1; i < times.length; i++) {
      const before = times[i - 1]!;
      const after = times[i]!;
      if (after - before <= MASK_MAX_GAP_MS) continue;
      for (const [a, b] of ranges) {
        const start = Math.max(a, mask.offsetMs + before);
        const end = Math.min(b, mask.offsetMs + after);
        if (end > start) gaps.push([start, end]);
      }
    }
    masks.push({ rawPath: mask.rawPath, maskOffsetMs: mask.offsetMs, ranges, sourceRange: [from, to], gaps: mergeTimeRanges(gaps) });
  }
  const coverage = mergeTimeRanges(masks.flatMap((m) => m.ranges));
  const useFallback = masks.length > 0 || track.blurForMissingMask;
  const uncovered = useFallback ? subtractTimeRanges(mergeTimeRanges(wanted), coverage) : [];
  const missed = !useFallback && wanted.length > 0;

  // Match the overlay order. A working mask can replace the fallback beneath it, while
  // the mask's short padded edges contribute whole-frame blur of their own.
  let fallback = mergeTimeRanges([...uncovered, ...masks.flatMap((m) => m.gaps)]);
  for (const { ranges, gaps, sourceRange } of masks) {
    const enabled = subtractTimeRanges(mergeTimeRanges(ranges), gaps);
    fallback = mergeTimeRanges([
      ...subtractTimeRanges(fallback, enabled),
      ...subtractTimeRanges(enabled, [sourceRange]),
    ]);
  }
  // A look change can split a blur-on span. A camera cut can shorten it.
  // Only an actual end of blur-on time switches off the fallback.
  const blurOffAt = new Set(mergeTimeRanges(blurOn).map(([, end]) => end).filter((end) => end < opts.durationMs));
  // Reconnect pieces use black padding. Avoid counting that padding as a blur fallback.
  const reportableFallback = multi && track.blurForMissingMask
    ? fallback.map(([a, b]): TimeRange => [a, Math.min(b, videoEnd)]).filter(([a, b]) => b > a)
    : fallback;
  return { masks, uncovered, fallback: reportableFallback, missed, blurOffAt };
}

/**
 * The track's mask, when it can be trusted for the whole of this video: readable, and leaving
 * no more than MASK_MAX_GAP_MS uncovered at the start, the end, or between two of its frames
 * (see there for why). Its frame times are read from the file itself, not taken on trust.
 */
async function usableMask(track: TrackInput, mask: MaskInput | undefined, { opts }: Pick<RenderContext, "opts">): Promise<MaskInput | null> {
  if (!mask) return null;
  let times: number[];
  try {
    times = await probeFrameTimesMs(opts.ffprobe, mask.rawPath, RAW_FORMATS, opts.timeoutMs);
  } catch (err) {
    if (!(err instanceof FfmpegError) || isStorageFailure(err)) throw err;
    return null;
  }
  if (times.length < 2) return null;
  const videoStart = Math.max(0, track.offsetMs);
  const videoEnd = Math.min(track.endOffsetMs ?? opts.durationMs, opts.durationMs);
  if (mask.offsetMs + times[0]! - videoStart > MASK_MAX_GAP_MS) return null;
  if (videoEnd - (mask.offsetMs + times.at(-1)!) > MASK_MAX_GAP_MS) return null;
  for (let i = 1; i < times.length; i++) if (times[i]! - times[i - 1]! > MASK_MAX_GAP_MS) return null;
  return mask;
}

function pieceCanvas(height: number) {
  const width = even((height * 16) / 9);
  return {
    scale: `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
    pad: `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`,
  };
}

function mixTracks(labels: string[]) {
  return `${labels.join("")}amix=inputs=${labels.length}:normalize=0:dropout_transition=0`;
}

function lightenVideo(pieces: string[], filters: string[], prefix: string) {
  let video = pieces[0]!;
  for (let i = 1; i < pieces.length; i++) {
    const next = `[${prefix}${i}]`;
    filters.push(`${video}${pieces[i]}blend=all_mode=lighten${next}`);
    video = next;
  }
  return video;
}

/**
 * Merge aligned pieces of one person's track. Each piece is silent / black outside the time
 * it covers, so mixing the audio and taking the brighter pixel of the videos ("lighten")
 * shows whichever piece was recording at each moment.
 */
async function mergePieces(
  kind: "audio" | "video",
  parts: Array<{ path: string; hasAudio: boolean }>,
  out: string,
  { opts, encoder, duration, timeoutMs, gainDb, videoHeight }: RenderContext,
) {
  const inputs = parts.flatMap((p) => ["-i", p.path]);
  // Audio files are levelled after merging (levelWav); a video's sound takes the person's gain here.
  const volume = kind === "video" ? volumeFilter(gainDb) : "";
  const after = volume ? `,${volume}` : "";
  const mix = (labels: string[]) =>
    labels.length > 1
      ? `${mixTracks(labels)}${after}[a]`
      : `${labels[0]}${volume || "anull"}[a]`;
  if (kind === "audio") {
    await run(
      opts.ffmpeg,
      ["-y", "-hide_banner", "-nostdin", ...inputs, "-filter_complex", mix(parts.map((_, i) => `[${i}:a]`)), "-map", "[a]",
        "-t", duration, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", out],
      { timeoutMs },
    );
    return;
  }
  const filters: string[] = [];
  const video = lightenVideo(parts.map((_, i) => `[${i}:v]`), filters, "v");
  const audioLabels = parts.flatMap((p, i) => (p.hasAudio ? [`[${i}:a]`] : []));
  if (audioLabels.length) filters.push(mix(audioLabels));
  await runVideo(
    opts.ffmpeg,
    // One piece left (the others were unreadable): nothing to blend, so its video is mapped straight.
    ["-y", "-hide_banner", "-nostdin", ...inputs, ...(filters.length ? ["-filter_complex", filters.join(";")] : []), "-map", parts.length > 1 ? video : "0:v",
      ...(audioLabels.length ? ["-map", "[a]", ...AAC_ARGS] : []),
      "-t", duration, ...cappedVideo(videoHeight ?? videoTier(opts.videoQuality).height, encoder), "-r", rate(opts),
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", out],
    encoder, timeoutMs,
  );
}

/** Stage each aligned piece, then merge it with the conventional video or audio rules. */
async function renderAndMergePieces(
  recipe: OutputRecipe, path: string, workDir: string, ctx: RenderContext,
  skip?: (piece: TrackInput, err: FfmpegError) => void,
): Promise<boolean | undefined> {
  const audio = recipe.kind === "audio";
  const parts: Array<{ path: string; hasAudio: boolean }> = [];
  for (const original of recipe.pieces) {
    const piece = { ...original, kind: recipe.kind, participantId: recipe.participantId };
    const partPath = join(workDir, `${piece.trackId}.part.${audio ? "wav" : "mp4"}`);
    try {
      parts.push({ path: partPath, hasAudio: await renderPiece(piece, partPath, { ...ctx, gainDb: undefined, multi: true }) });
    } catch (err) {
      if (!skip || !(err instanceof FfmpegError)) throw err;
      skip(piece, err);
    }
  }
  if (!parts.length) return undefined;
  await mergePieces(audio ? "audio" : "video", parts, path, ctx);
  await Promise.all(parts.map((part) => rm(part.path, { force: true })));
  return parts.some((part) => part.hasAudio);
}

const even = (x: number) => Math.floor(x / 2) * 2;

function groupBy<T>(items: T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return [...groups.values()];
}

/**
 * Fonts tried for tile names when none is configured: Inter (the app's typeface; Debian's
 * fonts-inter in Docker), then DejaVu, then macOS.
 */
export const FONT_CANDIDATES = [
  "/usr/share/fonts/opentype/inter/Inter-Medium.otf",
  "/usr/share/fonts/opentype/inter/Inter-Regular.otf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/TTF/DejaVuSans.ttf",
  "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf",
  "/usr/share/fonts/noto/NotoSans-Regular.ttf",
  "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  "/System/Library/Fonts/Supplemental/Arial.ttf",
  "/System/Library/Fonts/Helvetica.ttc",
];

export async function findFont(candidates = FONT_CANDIDATES): Promise<string | null> {
  for (const path of candidates) {
    try {
      await access(path);
      return path;
    } catch {}
  }
  return null;
}

/** Fonts with many scripts (Arabic, Hebrew, Armenian…), for names Inter has no letters for. */
export const WIDE_FONT_CANDIDATES = [
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/TTF/DejaVuSans.ttf",
  "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf",
  "/usr/share/fonts/noto/NotoSans-Regular.ttf",
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/System/Library/Fonts/Supplemental/Arial.ttf",
];

async function labelFonts(configured: string | null | undefined) {
  if (configured !== undefined) return { font: configured, wide: null };
  const font = await findFont();
  // Only automatic selection uses a fallback font for names in other scripts.
  return { font, wide: font ? await findFont(WIDE_FONT_CANDIDATES) : null };
}

/** Latin, Greek and Cyrillic letters, digits, punctuation and currency signs: what Inter can write. */
const NARROW_SCRIPTS = /^[\u0020-\u024F\u0370-\u03FF\u0400-\u04FF\u1E00-\u1EFF\u2000-\u206F\u20A0-\u20CF]*$/;

/** The font for one name: the usual one, or the wide one when the name has letters the usual one lacks. */
export function fontForName(name: string, font: string, wide: string | null): string {
  return wide && !NARROW_SCRIPTS.test(name) ? wide : font;
}

const MAX_LABEL_CHARS = 32;

/**
 * A drawtext filter (with a leading comma) that writes `name` onto a tile. The name goes
 * through a text file with expansion off, so quotes, colons, % or backslashes in a guest's
 * name can't break or inject into the filter graph. Returns "" if the font path itself
 * can't be quoted safely.
 */
async function nameLabel(font: string, name: string, tile: { w: number; h: number }, centred: boolean, textPath: string) {
  if (font.includes("'") || textPath.includes("'")) return "";
  const clean = name.replace(/[\u0000-\u001f]/g, " ").trim() || "Participant";
  const text = [...clean].length > MAX_LABEL_CHARS ? `${[...clean].slice(0, MAX_LABEL_CHARS - 1).join("")}…` : clean;
  await writeFile(textPath, text);
  const common = `fontfile='${font}':textfile='${textPath}':expansion=none:fontcolor=white`;
  if (centred) {
    const size = Math.max(16, Math.round(tile.h * 0.06));
    return `,drawtext=${common}:fontsize=${size}:x=(w-tw)/2:y=(h-th)/2`;
  }
  // A small tag in the corner: lighter and smaller than a caption, so it names the person
  // without sitting on the picture.
  const size = Math.max(12, Math.round(tile.h * 0.034));
  const pad = Math.round(size * 0.5);
  const margin = Math.round(size * 0.9) + pad;
  return (
    `,drawtext=${common}:fontsize=${size}:box=1:boxcolor=black@0.42:boxborderw=${pad}` +
    `:x=${margin}:y=h-th-${margin}`
  );
}

async function planSpeakerShots(
  opts: PipelineOptions, participants: string[], withCamera: Set<string>,
  audioPath: (id: string) => string | undefined, timeoutMs: number,
): Promise<Shot[]> {
  if (participants.length < 2) return [];
  const duration = opts.durationMs / 1000;
  const speech = new Map<string, Interval[]>();
  for (const id of participants) {
    const path = audioPath(id);
    speech.set(id, path ? await detectSpeech(opts.ffmpeg, path, duration, timeoutMs).catch((err: unknown) => { if (isStorageFailure(err)) throw err; return []; }) : []);
  }
  return speakerShots(speech, duration, withCamera);
}

/** One tile per participant (their camera, or a dark tile when audio-only), all audio mixed. */
async function renderCombined(
  tracks: TrackInput[],
  rendered: OutputFile[],
  opts: PipelineOptions,
  timeoutMs: number,
  encoder: VideoEncoder,
): Promise<OutputFile> {
  const participants = [...new Set(tracks.map((t) => t.participantId))];
  if (!rendered.some((o) => o.kind === "video" || o.kind === "screen")) return renderMix(rendered, opts, timeoutMs);
  const tiles = gridLayout(participants.length);
  const duration = sec(opts.durationMs);
  const args: string[] = [];
  const acceleratedInputs: number[] = [];
  const addVideoInput = (path: string) => {
    if (opts.videoHwaccel === "cuda" && encoder === "h264_nvenc") {
      acceleratedInputs.push(args.length);
      args.push("-hwaccel", "cuda");
    }
    args.push("-i", path);
  };
  const filters: string[] = [`color=c=black:s=1920x1080:r=${rate(opts)}:d=${duration}[base]`];
  const audioLabels: string[] = [];
  const voices: string[] = [];
  let input = 0;
  let canvas = "base";

  const { font, wide } = await labelFonts(opts.font);

  for (const [i, pid] of participants.entries()) {
    const tile = tiles[i]!;
    const video = rendered.find((o) => o.participantId === pid && o.kind === "video");
    const audio = rendered.find((o) => o.participantId === pid && o.kind === "audio" && !o.original);
    const name = tracks.find((t) => t.participantId === pid)!.participantName;
    // Name tag like in the room: bottom-left on a camera, centred on an audio-only tile.
    // Switched off in the studio's settings: only a tile with no picture keeps its name, since nothing else says whose it is.
    const wanted = opts.nameLabels !== false || !video;
    const label = font && wanted ? await nameLabel(fontForName(name, font, wide), name, tile, !video, join(opts.workDir, `label-${i}.txt`)) : "";
    if (video) {
      addVideoInput(video.path);
      filters.push(
        `[${input}:v]${gridTile(tile, label)}[t${i}]`,
      );
      input++;
    } else {
      filters.push(`color=c=${TILE_BG}:s=${tile.w}x${tile.h}:r=${rate(opts)}:d=${duration}${label}[t${i}]`);
    }
    filters.push(`[${canvas}][t${i}]overlay=x=${tile.x}:y=${tile.y}:shortest=0[c${i}]`);
    canvas = `c${i}`;
    if (audio) voices.push(audio.path);
  }
  // Follows the speaker: whoever has the floor fills the frame; the grid stays under it for the
  // rest. Worked out from each person's own audio, so it needs no transcript. If it can't be
  // worked out, the video is the grid: never a reason to fail.
  const shots = opts.combinedLayout === "speaker"
    ? await planSpeakerShots(opts, participants,
        new Set(rendered.filter((file) => file.kind === "video").map((file) => file.participantId!)),
        (id) => rendered.find((file) => file.participantId === id && file.kind === "audio" && !file.original)?.path,
        timeoutMs)
    : [];
  for (const overlay of combinedOverlays(shots, rendered, PIP)) {
    const { layer, slot, source, rect } = overlay;
    const background = layer === "screen" ? "black" : TILE_BG;
    let label = "";
    if (layer === "speaker" && font && opts.nameLabels !== false) {
      const name = tracks.find((t) => t.participantId === source.participantId)!.participantName;
      label = await nameLabel(fontForName(name, font, wide), name, rect, false, join(opts.workDir, `label-full-${slot}.txt`));
    }
    addVideoInput(source.path);
    canvas = addTimedOverlay(filters, canvas, `[${input}:v]`, overlay, gridTile(rect, label, background));
    input++;
  }
  // The studio's logo, small in the top-right corner, over everything.
  if (opts.logoPath) {
    args.push("-i", opts.logoPath);
    filters.push(`[${input}:v]scale=${LOGO.maxW}:${LOGO.h}:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=${LOGO.opacity}[logo]`);
    filters.push(`[${canvas}][logo]overlay=x=W-w-${LOGO.margin}:y=${LOGO.margin}:shortest=0[cl]`);
    canvas = "cl";
    input++;
  }
  // Voices go in after the cameras, so their input numbers follow.
  if (!opts.loudness) {
    for (const path of voices) {
      args.push("-i", path);
      audioLabels.push(`[${input}:a]`);
      input++;
    }
  }

  const mixAudio = voices.length > 0;
  let gainDb: number | undefined;
  if (mixAudio && opts.loudness) {
    // Level the mix as a whole: several levelled voices together are louder than one, and
    // their peaks can add up. Mixed into a float WAV first, which can't clip, to measure it.
    const mixPath = join(opts.workDir, "mix.wav");
    await run(
      opts.ffmpeg,
      ["-y", "-hide_banner", "-nostdin", ...voices.flatMap((p) => ["-i", p]), "-filter_complex",
        voices.length > 1
          ? `${voices.map((_, i) => `[${i}:a]`).join("")}amix=inputs=${voices.length}:normalize=0:dropout_transition=0[a]`
          : "[0:a]anull[a]",
        "-map", "[a]", "-t", duration, "-c:a", "pcm_f32le", mixPath],
      { timeoutMs },
    );
    gainDb = loudnessGain(await measureLoudness(opts.ffmpeg, mixPath, timeoutMs), opts.loudness);
    // The mix replaces the separate voices as the combined video's sound.
    args.push("-i", mixPath);
    filters.push(`[${input}:a]${volumeFilter(gainDb) || "anull"}[a]`);
    input++;
  } else if (audioLabels.length > 1) {
    filters.push(`${audioLabels.join("")}amix=inputs=${audioLabels.length}:normalize=0:dropout_transition=0[a]`);
  } else if (mixAudio) {
    filters.push(`${audioLabels[0]}anull[a]`);
  }

  const path = join(opts.workDir, "combined.mp4");
  const prefix = ["-y", "-hide_banner", "-nostdin"];
  const filterArgs = await complexFilterArgs(filters.join(";"), opts.ffmpeg, join(opts.workDir, "combined-filter.txt"));
  const compositeArgs = [
    ...prefix, ...args, ...filterArgs, "-map", `[${canvas}]`,
    ...(mixAudio ? ["-map", "[a]", ...AAC_ARGS] : []),
    "-t", duration, ...h264Args(encoder, 23), "-r", rate(opts),
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", path,
  ];
  try {
    // FFmpeg otherwise tolerates some failed decoded frames and can return success.
    const attempt = acceleratedInputs.length ? ["-max_error_rate", "0", ...compositeArgs] : compositeArgs;
    await runVideo(opts.ffmpeg, attempt, encoder, timeoutMs);
  } catch (err) {
    if (acceleratedInputs.length === 0 || !(err instanceof VideoEncodeError)) throw err;
    console.warn("CUDA composite render failed; retrying with software decoding");
    await rm(path, { force: true });
    const softwareArgs = [...compositeArgs];
    for (const index of acceleratedInputs.reverse()) softwareArgs.splice(index + prefix.length, 2);
    await runVideo(opts.ffmpeg, softwareArgs, encoder, timeoutMs);
  }
  if (mixAudio && opts.loudness) await rm(join(opts.workDir, "mix.wav"), { force: true });
  return { kind: "combined", path, fileName: "Combined.mp4", contentType: "video/mp4",
    durationMs: await probeDurationMs(opts.ffprobe, path, opts.timeoutMs), ...(gainDb !== undefined && { gainDb }) };
}

/** Nobody had video (an audio-only show, or everyone's camera off): everyone's voices mixed into one WAV. */
async function renderMix(rendered: OutputFile[], opts: PipelineOptions, timeoutMs: number): Promise<OutputFile> {
  const voices = rendered.filter((o) => o.kind === "audio" && !o.original).map((o) => o.path);
  const duration = sec(opts.durationMs);
  const inputs = voices.flatMap((p) => ["-i", p]);
  const mix =
    voices.length > 1
      ? `${voices.map((_, i) => `[${i}:a]`).join("")}amix=inputs=${voices.length}:normalize=0:dropout_transition=0`
      : "[0:a]anull";
  const path = join(opts.workDir, "combined.wav");
  let gainDb: number | undefined;
  if (opts.loudness) {
    // Level the mix as a whole, like the combined video's sound: mixed in float first, measured, then the gain.
    const floatPath = join(opts.workDir, "mix.wav");
    await run(opts.ffmpeg, ["-y", "-hide_banner", "-nostdin", ...inputs, "-filter_complex", `${mix}[a]`, "-map", "[a]",
      "-t", duration, "-c:a", "pcm_f32le", floatPath], { timeoutMs });
    gainDb = loudnessGain(await measureLoudness(opts.ffmpeg, floatPath, timeoutMs), opts.loudness);
    await run(opts.ffmpeg, ["-y", "-hide_banner", "-nostdin", "-i", floatPath, "-af", volumeFilter(gainDb) || "anull",
      "-c:a", "pcm_s16le", path], { timeoutMs });
  } else {
    await run(opts.ffmpeg, ["-y", "-hide_banner", "-nostdin", ...inputs, "-filter_complex", `${mix}[a]`, "-map", "[a]",
      "-t", duration, "-c:a", "pcm_s16le", path], { timeoutMs });
  }
  return { kind: "combined", path, fileName: "Combined.wav", contentType: "audio/wav",
    durationMs: await probeDurationMs(opts.ffprobe, path, opts.timeoutMs), ...(gainDb !== undefined && { gainDb }) };
}

// MediaRecorder output has no index and sometimes odd timestamps: regenerate them.
/** What MediaRecorder writes (WebM, or MP4 in Safari): other demuxers never see a guest's bytes. */
export const RAW_FORMATS = "matroska,webm,mov,mp4,m4a";
const RAW_INPUT_FLAGS = ["-fflags", "+genpts", "-format_whitelist", RAW_FORMATS];
const INPUT_FLAGS = ["-y", "-hide_banner", "-nostdin", ...RAW_INPUT_FLAGS];

/** "Sam", "Sam (2)" when two people share a name; safe for file names everywhere. */
function uniqueNames(tracks: TrackInput[]) {
  const byParticipant = new Map<string, string>();
  const used = new Map<string, number>();
  for (const t of tracks) {
    if (byParticipant.has(t.participantId)) continue;
    const clean = t.participantName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").trim() || "Participant";
    const n = (used.get(clean) ?? 0) + 1;
    used.set(clean, n);
    byParticipant.set(t.participantId, n === 1 ? clean : `${clean} (${n})`);
  }
  return new Map(tracks.map((t) => [t.trackId, byParticipant.get(t.participantId)!]));
}
