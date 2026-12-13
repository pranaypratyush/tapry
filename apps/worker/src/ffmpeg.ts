import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";

export class FfmpegError extends Error {
  constructor(
    message: string,
    readonly stderrTail: string,
  ) {
    super(message);
  }
}

/** The work was stopped on purpose (the host cancelled it): not a failure of any file. */
export class CancelledError extends Error {
  constructor() {
    super("Stopped before it finished");
  }
}

const cancelScope = new AsyncLocalStorage<AbortSignal>();

export function currentCancelSignal(): AbortSignal | undefined {
  return cancelScope.getStore();
}

export function throwIfCancelled(): void {
  if (cancelScope.getStore()?.aborted) throw new CancelledError();
}

/**
 * Runs `work` so that every binary it starts (through `run`, however deep) is killed when
 * `signal` aborts, and none is started after that: each rejects with CancelledError. Lets a
 * job be stopped without handing a signal to every step of the pipeline.
 */
export function withCancel<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return cancelScope.run(signal, work);
}

/**
 * Run a binary; resolves with stdout on exit 0 (or the end of stderr, with `stderr: true`:
 * ffmpeg's filters report measurements there), rejects with the end of stderr otherwise.
 */
export function run(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; maxOutputBytes?: number; stderr?: boolean } = {},
): Promise<string> {
  const cancel = cancelScope.getStore();
  return new Promise((resolve, reject) => {
    if (cancel?.aborted) return reject(new CancelledError());
    const detached = process.platform !== "win32";
    const child = spawn(bin, args, { detached, stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => {
      if (!detached || child.pid === undefined) {
        child.kill("SIGKILL");
        return;
      }
      // A wrapper's descendants can hold the output pipes open after the wrapper exits.
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
      }
    };
    cancel?.addEventListener("abort", stop, { once: true });
    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let failure: string | undefined;
    const fail = (message: string) => {
      if (failure || cancel?.aborted) return;
      failure = message;
      stop();
    };
    child.stdout.on("data", (d: Buffer) => {
      if (failure || cancel?.aborted) return;
      stdoutBytes += d.length;
      if (opts.maxOutputBytes !== undefined && stdoutBytes > opts.maxOutputBytes) {
        fail(`${bin} exceeded the ${opts.maxOutputBytes}-byte output limit`);
      } else if (!opts.stderr) {
        stdout += d;
      }
    });
    // Keep only the tail: ffmpeg is chatty and only the last lines explain a failure.
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-8000)));
    const timer = opts.timeoutMs
      ? setTimeout(() => fail(`${bin} timed out after ${opts.timeoutMs} ms`), opts.timeoutMs)
      : undefined;
    child.on("error", (err) => {
      clearTimeout(timer);
      cancel?.removeEventListener("abort", stop);
      reject(new FfmpegError(`Could not run ${bin}: ${err.message}`, ""));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      cancel?.removeEventListener("abort", stop);
      // Killed because the work was cancelled: said as that, so nothing treats it as a bad file.
      if (cancel?.aborted) return reject(new CancelledError());
      if (failure) return reject(new FfmpegError(failure, stderr.slice(-2000)));
      if (code === 0) resolve(opts.stderr ? stderr : stdout);
      else reject(new FfmpegError(`${bin} exited with ${signal ?? code}`, stderr.slice(-2000)));
    });
  });
}

const METADATA_PROBE_LIMITS = { timeoutMs: 60_000, maxOutputBytes: 64 * 1024 };
const PACKET_PROBE_LIMITS = { timeoutMs: 15 * 60_000, maxOutputBytes: 32 * 1024 * 1024 };
const MAX_FRAME_PACKETS = 2_000_000;
const MAX_PACKETS_PER_SECOND = 120;

/** Container duration in ms, or null if ffprobe can't tell (e.g. unfinalized WebM). */
export async function probeDurationMs(ffprobe: string, file: string): Promise<number | null> {
  const out = await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], METADATA_PROBE_LIMITS);
  const seconds = Number.parseFloat(out.trim());
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}

/** Stream kinds present in a file, e.g. ["video", "audio"]. */
export async function probeStreams(ffprobe: string, file: string, formatWhitelist?: string): Promise<string[]> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-show_entries", "stream=codec_type", "-of", "csv=p=0", file,
  ], METADATA_PROBE_LIMITS);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** The height of a file's first video stream in pixels; null when it has none or doesn't say. */
export async function probeVideoHeight(ffprobe: string, file: string, formatWhitelist?: string): Promise<number | null> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", file,
  ], METADATA_PROBE_LIMITS);
  const height = Number.parseInt(out.trim().split("\n")[0] ?? "", 10);
  return Number.isFinite(height) && height > 0 ? height : null;
}

/**
 * When each video frame of a file is shown (ms, in order), read from its packets: works on
 * MediaRecorder's unfinished WebM, which has no container duration. This scans one track.
 */
export async function probeFrameTimesMs(ffprobe: string, file: string, formatWhitelist?: string): Promise<number[]> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file,
  ], PACKET_PROBE_LIMITS);
  const times: number[] = [];
  let first = Infinity;
  let last = -Infinity;
  // Parse one line at a time to avoid retaining a second array of packet strings.
  for (let start = 0; start < out.length;) {
    const newline = out.indexOf("\n", start);
    const end = newline === -1 ? out.length : newline;
    const time = Math.round(Number.parseFloat(out.slice(start, end)) * 1000);
    start = end + 1;
    if (!Number.isFinite(time)) continue;
    if (times.length === MAX_FRAME_PACKETS) {
      throw new FfmpegError(`${ffprobe} exceeded the ${MAX_FRAME_PACKETS}-packet limit`, "");
    }
    times.push(time);
    first = Math.min(first, time);
    last = Math.max(last, time);
  }
  // Use the actual timestamp span and one second of headroom for short tracks and bursts.
  if (times.length > 0 && times.length > MAX_PACKETS_PER_SECOND * ((last - first) / 1000 + 1)) {
    throw new FfmpegError(`${ffprobe} reported an implausible video packet rate (limit ${MAX_PACKETS_PER_SECOND}/s)`, "");
  }
  return times.sort((a, b) => a - b);
}
