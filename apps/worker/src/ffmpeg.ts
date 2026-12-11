import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";

/** A long speaker timeline can exceed the OS limit for a single command argument. */
export async function filterGraphArgs(graph: string, scriptPath: string): Promise<string[]> {
  if (Buffer.byteLength(graph) <= 64 * 1024) return ["-filter_complex", graph];
  await writeFile(scriptPath, graph);
  return ["-filter_complex_script", scriptPath];
}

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
export function run(bin: string, args: string[], opts: { timeoutMs?: number; stderr?: boolean } = {}): Promise<string> {
  const cancel = cancelScope.getStore();
  return new Promise((resolve, reject) => {
    if (cancel?.aborted) return reject(new CancelledError());
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => child.kill("SIGKILL");
    cancel?.addEventListener("abort", stop, { once: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    // Keep only the tail: ffmpeg is chatty and only the last lines explain a failure.
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-8000)));
    const timer = opts.timeoutMs
      ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs)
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
      if (code === 0) resolve(opts.stderr ? stderr : stdout);
      else reject(new FfmpegError(`${bin} exited with ${signal ?? code}`, stderr.slice(-2000)));
    });
  });
}

/** Container duration in ms, or null if ffprobe can't tell (e.g. unfinalized WebM). */
export async function probeDurationMs(ffprobe: string, file: string): Promise<number | null> {
  const out = await run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  const seconds = Number.parseFloat(out.trim());
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}

/** Stream kinds present in a file, e.g. ["video", "audio"]. */
export async function probeStreams(ffprobe: string, file: string, formatWhitelist?: string): Promise<string[]> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-show_entries", "stream=codec_type", "-of", "csv=p=0", file,
  ]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** The height of a file's first video stream in pixels; null when it has none or doesn't say. */
export async function probeVideoHeight(ffprobe: string, file: string, formatWhitelist?: string): Promise<number | null> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", file,
  ]);
  const height = Number.parseInt(out.trim().split("\n")[0] ?? "", 10);
  return Number.isFinite(height) && height > 0 ? height : null;
}

/**
 * When each video frame of a file is shown (ms, in order), read from its packets: works on
 * MediaRecorder's unfinished WebM, which has no duration. Reads the whole file, so for small ones.
 */
export async function probeFrameTimesMs(ffprobe: string, file: string, formatWhitelist?: string): Promise<number[]> {
  const out = await run(ffprobe, [
    "-v", "error", ...(formatWhitelist ? ["-format_whitelist", formatWhitelist] : []),
    "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file,
  ]);
  return out
    .split("\n")
    .map((line) => Number.parseFloat(line))
    .filter((t) => Number.isFinite(t))
    .map((t) => Math.round(t * 1000))
    .sort((a, b) => a - b);
}
