import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { rm, stat } from "node:fs/promises";

export class FfmpegError extends Error {
  constructor(
    message: string,
    readonly stderrTail: string,
    readonly exitCode: number | null = null,
  ) {
    super(message);
  }
}

/** Storage exhaustion is an environment failure, never an unreadable media track. */
export function isStorageFailure(error: unknown): boolean {
  if (!(error instanceof FfmpegError)) return false;
  // Input descriptions and metadata are supplied by the uploader, not FFmpeg diagnostics.
  const lines = error.stderrTail.split("\n");
  // A truncated tail can start in an unknown metadata block: ignore its first fragment
  // and indented continuations until a top-level line restores context.
  const truncated = error.stderrTail.length >= 2000;
  if (truncated) lines.shift();
  let blockIndent = truncated ? 0 : -1;
  const diagnostic: string[] = [];
  for (const line of lines) {
    const indent = line.match(/^[ \t]*/)?.[0].length ?? 0;
    const text = line.trimStart();
    if (blockIndent >= 0 && indent > blockIndent) continue;
    blockIndent = -1;
    if (/^(?:Metadata:|Chapters:|Chapter #|Side data:)/.test(text)) {
      blockIndent = indent;
      continue;
    }
    if (/^(?:Input #\d|Stream #\d|Duration:)/.test(text)) continue;
    diagnostic.push(line);
  }
  return /(?:no space left on device|disk quota exceeded|\bENOSPC\b|\bEDQUOT\b)/i.test(`${error.message} ${diagnostic.join("\n")}`);
}

/** The work was stopped on purpose (the host cancelled it): not a failure of any file. */
export class CancelledError extends Error {
  declare cleanupErrors?: unknown[];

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

function progressTimeoutMs(): number {
  const configured = Number(process.env.FFMPEG_PROGRESS_TIMEOUT_MS);
  return Number.isInteger(configured) && configured > 0 && configured <= 2_147_483_647 ? configured : 5 * 60_000;
}

const PROGRESS_LINE = /^(?:frame|fps|stream_\d+_\d+_q|bitrate|total_size|out_time(?:_us|_ms)?|dup_frames|drop_frames|speed|progress)=/;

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
  opts: { timeoutMs?: number; maxOutputBytes?: number; stderr?: boolean; watchProgress?: boolean; onOutputTime?: (microseconds: number) => void; outputPaths?: readonly string[] } = {},
): Promise<string> {
  const cancel = cancelScope.getStore();
  return new Promise((resolve, reject) => {
    // Declared paths identify output boundaries and must be disposable files owned by this run.
    const paths = opts.outputPaths;
    const indices = paths?.map((path) => args.indexOf(path));
    if (indices && (indices.length === 0 || indices.some((index, i) =>
      index < 0 || args.lastIndexOf(paths![i]!) !== index || (i > 0 && index <= indices[i - 1]!)
    ))) return reject(new Error("Output paths must occur once in argument order"));
    let settled = false;
    const rejectAfterCleanup = (error: Error) => {
      if (settled) return;
      settled = true;
      if (!paths) return reject(error);
      void Promise.allSettled(paths.map((path) => rm(path, { force: true }))).then((results) => {
        const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (error instanceof CancelledError) {
          if (errors.length) (error.cleanupErrors ??= []).push(...errors);
          return reject(error);
        }
        reject(errors.length ? new AggregateError([error, ...errors], "FFmpeg failed and output cleanup failed") : error);
      });
    };
    if (cancel?.aborted) return rejectAfterCleanup(new CancelledError());
    const detached = process.platform !== "win32";
    const firstOutput = indices?.[0] ?? args.length - 1;
    const commandArgs = opts.watchProgress ? [...args.slice(0, firstOutput), "-nostats", "-progress", "pipe:2", ...args.slice(firstOutput)] : args;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, commandArgs, { detached, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      if (!paths) throw err;
      rejectAfterCleanup(new FfmpegError(`Could not run ${bin}: ${String(err)}`, ""));
      return;
    }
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
    let childError: FfmpegError | undefined;
    const fail = (message: string) => {
      if (failure || cancel?.aborted) return;
      failure = message;
      stop();
    };
    child.stdout!.on("data", (d: Buffer) => {
      if (failure || cancel?.aborted) return;
      stdoutBytes += d.length;
      if (opts.maxOutputBytes !== undefined && stdoutBytes > opts.maxOutputBytes) {
        fail(`${bin} exceeded the ${opts.maxOutputBytes}-byte output limit`);
      } else if (!opts.stderr) {
        stdout += d;
      }
    });
    const stallMs = opts.watchProgress ? progressTimeoutMs() : undefined;
    // Direct composition can rewrite several MP4s after media progress stops.
    // Match each faststart flag to its output group and require an overall deadline.
    const faststartPaths = stallMs !== undefined && opts.timeoutMs
      ? (indices ?? [firstOutput]).flatMap((end, i, boundaries) => {
        const start = (boundaries[i - 1] ?? -1) + 1;
        const flags = args.slice(start, end);
        return flags.some((arg, j) => arg === "-movflags" && flags[j + 1] === "+faststart") ? [args[end]!] : [];
      })
      : [];
    let watchdog: NodeJS.Timeout | undefined;
    let windowStartedAt = 0;
    let pendingLine = "";
    let latestOutputTime = 0;
    const checkStall = async () => {
      if (faststartPaths.length) {
        const outputTime = latestOutputTime;
        const checkedAt = Date.now();
        const files = await Promise.all(faststartPaths.map((path) => stat(path).catch(() => undefined)));
        // Progress, exit or cancellation can arrive during the checks.
        if (settled || failure || cancel?.aborted || latestOutputTime !== outputTime) return;
        const now = Date.now();
        const latestWrite = files.reduce(
          (latest, file) => file?.isFile() && file.mtimeMs > latest && Math.floor(file.mtimeMs) <= now ? file.mtimeMs : latest,
          windowStartedAt,
        );
        if (latestWrite > windowStartedAt) {
          windowStartedAt = Math.max(checkedAt, latestWrite);
          watchdog?.refresh();
          return;
        }
      }
      fail(`${bin} output time did not advance for ${stallMs} ms`);
    };
    // FFmpeg is chatty and only the last lines explain a failure.
    const keepStderr = (chunk: string) => { stderr = (stderr + chunk).slice(-8000); };
    child.stderr!.on("data", (d: Buffer) => {
      const chunk = d.toString();
      if (stallMs === undefined) return keepStderr(chunk);
      const lines = (pendingLine + chunk).split("\n");
      pendingLine = lines.pop()!.slice(-8000);
      for (const line of lines) {
        if (!PROGRESS_LINE.test(line)) {
          keepStderr(line + "\n");
          continue;
        }
        const timestamp = /^out_time_us=(\d+)\r?$/.exec(line);
        if (!timestamp || failure || cancel?.aborted) continue;
        const outputTime = Number(timestamp[1]);
        if (Number.isFinite(outputTime) && outputTime > latestOutputTime) {
          latestOutputTime = outputTime;
          // Seeking and filter startup may precede output by minutes. Keep the overall
          // deadline in charge until the encoder has actually moved past time zero.
          if (faststartPaths.length) windowStartedAt = Date.now();
          if (watchdog) watchdog.refresh();
          else watchdog = setTimeout(checkStall, stallMs);
          try {
            opts.onOutputTime?.(outputTime);
          } catch (err) {
            fail(`FFmpeg progress callback failed: ${String(err)}`);
          }
        }
      }
    });
    const timer = opts.timeoutMs
      ? setTimeout(() => fail(`${bin} timed out after ${opts.timeoutMs} ms`), opts.timeoutMs)
      : undefined;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(watchdog);
      cancel?.removeEventListener("abort", stop);
    };
    child.on("error", (err) => {
      const error = new FfmpegError(`Could not run ${bin}: ${err.message}`, "");
      // A signalling error does not necessarily mean the child has stopped writing.
      if (paths) {
        childError ??= error;
        return;
      }
      cleanup();
      rejectAfterCleanup(error);
    });
    child.on("close", (code, signal) => {
      cleanup();
      if (!PROGRESS_LINE.test(pendingLine)) keepStderr(pendingLine);
      // Killed because the work was cancelled: said as that, so nothing treats it as a bad file.
      if (cancel?.aborted) return rejectAfterCleanup(new CancelledError());
      if (childError) return rejectAfterCleanup(childError);
      if (failure) return rejectAfterCleanup(new FfmpegError(failure, stderr.slice(-2000), code));
      if (code === 0) {
        if (!settled) { settled = true; resolve(opts.stderr ? stderr : stdout); }
      } else rejectAfterCleanup(new FfmpegError(`${bin} exited with ${signal ?? code}`, stderr.slice(-2000), code));
    });
  });
}

const METADATA_PROBE_LIMITS = { timeoutMs: 60_000, maxOutputBytes: 64 * 1024 };
const PACKET_PROBE_LIMITS = { timeoutMs: 15 * 60_000, maxOutputBytes: 32 * 1024 * 1024 };
const probeTimeout = (limit: number, requested?: number) => requested && requested > 0 ? Math.min(limit, requested) : limit;
const MAX_FRAME_PACKETS = 2_000_000;
const MAX_PACKETS_PER_SECOND = 120;

/** Container duration in ms, or null if ffprobe can't tell (e.g. unfinalized WebM). */
export async function probeDurationMs(ffprobe: string, file: string, timeoutMs?: number): Promise<number | null> {
  const out = await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { ...METADATA_PROBE_LIMITS, timeoutMs: probeTimeout(METADATA_PROBE_LIMITS.timeoutMs, timeoutMs) });
  const seconds = Number.parseFloat(out.trim());
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}

/** Stream kinds present in a file, e.g. ["video", "audio"]. */
export async function probeStreams(ffprobe: string, file: string, formatWhitelist?: string, timeoutMs?: number): Promise<string[]> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-show_entries", "stream=codec_type", "-of", "csv=p=0", file,
  ], { ...METADATA_PROBE_LIMITS, timeoutMs: probeTimeout(METADATA_PROBE_LIMITS.timeoutMs, timeoutMs) });
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** The height of a file's first video stream in pixels; null when it has none or doesn't say. */
export async function probeVideoHeight(ffprobe: string, file: string, formatWhitelist?: string, timeoutMs?: number): Promise<number | null> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", file,
  ], { ...METADATA_PROBE_LIMITS, timeoutMs: probeTimeout(METADATA_PROBE_LIMITS.timeoutMs, timeoutMs) });
  const height = Number.parseInt(out.trim().split("\n")[0] ?? "", 10);
  return Number.isFinite(height) && height > 0 ? height : null;
}

/**
 * When each video frame of a file is shown (ms, in order), read from its packets: works on
 * MediaRecorder's unfinished WebM, which has no container duration. This scans one track.
 */
export async function probeFrameTimesMs(ffprobe: string, file: string, formatWhitelist?: string, timeoutMs?: number): Promise<number[]> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file,
  ], { ...PACKET_PROBE_LIMITS, timeoutMs: probeTimeout(PACKET_PROBE_LIMITS.timeoutMs, timeoutMs) });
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
