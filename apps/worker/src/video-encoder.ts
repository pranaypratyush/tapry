import { FfmpegError, run } from "./ffmpeg.js";

export type VideoEncoder = "libx264" | "h264_nvenc";
export type ArchiveEncoder = "libx265" | "hevc_nvenc" | "av1_nvenc";

export interface VideoEncoderResult {
  requested: VideoEncoder;
  actual: VideoEncoder;
  fallback?: "probe_failed" | "encode_failed";
}

/** Prevent a failed hardware encode from being treated as one bad guest track. */
export class VideoEncodeError extends Error {
  constructor(cause: FfmpegError) {
    super("Hardware video encode failed", { cause });
  }
}

export function h264Args(encoder: VideoEncoder, quality: number, maxBitrate?: number): string[] {
  const settings = encoder === "h264_nvenc"
    ? nvencQualityArgs(quality)
    : ["-preset", "veryfast", "-crf", String(quality)];
  const cap = maxBitrate === undefined ? [] : ["-maxrate", String(maxBitrate), "-bufsize", String(maxBitrate * 2)];
  return ["-c:v", encoder, ...settings, ...cap];
}

/** The archive is encoded to its requested codec even when the browser MP4 uses CPU fallback. */
export function archiveVideoArgs(encoder: ArchiveEncoder, quality: "balanced" | "high" = "balanced"): string[] {
  const value = quality === "high" ? 18 : 24;
  return ["-c:v", encoder, ...(encoder === "libx265" ? ["-preset", "fast", "-crf", String(value)] : nvencQualityArgs(value))];
}

function nvencQualityArgs(quality: number): string[] {
  return ["-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", String(quality), "-b:v", "0"];
}

/** Encode an actual frame at a supported recording size to check driver and device access. */
export async function canEncodeNvenc(ffmpeg: string): Promise<boolean> {
  try {
    await run(ffmpeg, [
      "-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=size=1280x720:rate=30",
      "-frames:v", "1", ...h264Args("h264_nvenc", 20), "-f", "null", "-",
    ], { timeoutMs: 10_000 });
    return true;
  } catch (err) {
    if (!(err instanceof FfmpegError)) throw err;
    return false;
  }
}

export async function runVideo(ffmpeg: string, args: string[], encoder: VideoEncoder, timeoutMs: number) {
  try {
    await run(ffmpeg, args, { timeoutMs });
  } catch (err) {
    if (encoder === "h264_nvenc" && err instanceof FfmpegError) throw new VideoEncodeError(err);
    throw err;
  }
}
