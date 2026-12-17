import { pickMimeType } from "@tapry/recorder";

export const PREFLIGHT_TIMESLICE_MS = 250;
const STOP_BUDGET_MS = 8000;
const MIN_STOP_WINDOW_MS = 3000;
const FORMAT_BUDGET_MS = 9000;
const READBACK_BUDGET_MS = 2000;
type ReadSample = { bytes: number; slowStop?: true };
type UntestedSample = { untested: true };

/** Only the chosen format and byte count leave this local test; sample media is discarded. */
export async function sampleRecording(stream: MediaStream, opts: { signal?: AbortSignal; sampleMs?: number; preferMp4?: boolean } = {}): Promise<(ReadSample & { mimeType: string }) | UntestedSample | null> {
  if (typeof MediaRecorder === "undefined" || opts.signal?.aborted || !stream.getAudioTracks().length) return null;
  const kind = stream.getVideoTracks().length ? "video" : "audio";
  const tried = new Set<string>();
  const endBy = Date.now() + FORMAT_BUDGET_MS;
  const clipMs = Math.min(2000, Math.max(250, opts.sampleMs ?? 1000));
  while (!opts.signal?.aborted) {
    let mimeType: string;
    try { mimeType = pickMimeType(kind, type => !tried.has(type) && MediaRecorder.isTypeSupported(type), { preferMp4: opts.preferMp4 }); }
    catch { return null; }
    // Leave enough time to observe a slow stop before starting another codec.
    if (endBy - Date.now() < clipMs + MIN_STOP_WINDOW_MS) return { untested: true };
    tried.add(mimeType);
    const sample = await trial(stream, mimeType, opts.signal, clipMs, endBy);
    if (sample) return "untested" in sample ? sample : { mimeType, ...sample };
  }
  return null;
}

async function trial(stream: MediaStream, mimeType: string, signal: AbortSignal | undefined, clipMs: number, endBy: number): Promise<ReadSample | UntestedSample | null> {
  let recorder: MediaRecorder | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let stopRequested = false;
  const parts: Blob[] = [];
  let total = 0;
  let finish!: (result: "stopped" | "slow-stop" | "failed" | "untested") => void;
  const done = new Promise<"stopped" | "slow-stop" | "failed" | "untested">(resolve => { finish = resolve; });
  let cancel!: () => void;
  const aborted = new Promise<null>(resolve => { cancel = () => resolve(null); });
  const onAbort = () => { finish("failed"); cancel(); };
  const onError = () => finish("failed");
  const onStop = () => finish("stopped");
  const onData = (event: BlobEvent) => {
    total += event.data.size;
    if (total > 8 * 1024 * 1024) finish("failed");
    else if (event.data.size) parts.push(event.data);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) return null;
    recorder = new MediaRecorder(stream, { mimeType });
    recorder.addEventListener("dataavailable", onData);
    recorder.addEventListener("stop", onStop);
    recorder.addEventListener("error", onError);
    recorder.start(PREFLIGHT_TIMESLICE_MS);
    stopTimer = setTimeout(() => {
      const remaining = endBy - Date.now();
      if (remaining < MIN_STOP_WINDOW_MS) { finish("untested"); return; }
      deadline = setTimeout(() => finish("slow-stop"), Math.min(STOP_BUDGET_MS, remaining));
      try {
        if (recorder?.state !== "inactive") recorder?.stop();
        stopRequested = true;
      } catch { finish("failed"); }
    }, clipMs);
    const result = await done;
    clearTimeout(deadline);
    if (signal?.aborted || result === "failed") return null;
    if (result === "untested") return { untested: true };
    if (total === 0) return null;
    recorder.removeEventListener("dataavailable", onData);
    const clip = new Blob(parts);
    if (clip.size !== total) return null;
    const timedOut = new Promise<null>(resolve => {
      deadline = setTimeout(() => resolve(null), READBACK_BUDGET_MS);
    });
    const data = await Promise.race([clip.arrayBuffer(), timedOut, aborted]);
    return !signal?.aborted && data && data.byteLength === clip.size
      ? { bytes: data.byteLength, ...(result === "slow-stop" && { slowStop: true }) }
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(stopTimer); clearTimeout(deadline);
    signal?.removeEventListener("abort", onAbort);
    if (recorder) {
      recorder.removeEventListener("dataavailable", onData);
      recorder.removeEventListener("stop", onStop);
      recorder.removeEventListener("error", onError);
      try { if (!stopRequested && recorder.state !== "inactive") recorder.stop(); } catch {}
    }
    parts.length = 0;
  }
}

/** Qualify the separate microphone recorder as well as the camera recorder. */
export async function sampleRecordingPaths(stream: MediaStream, opts: { signal?: AbortSignal; sampleMs?: number; preferMp4?: boolean } = {}): Promise<{ audio: string; video?: string; slowStop?: true } | UntestedSample | null> {
  const tracks = stream.getAudioTracks();
  if (!tracks.length || opts.signal?.aborted) return null;
  try {
    const audio = await sampleRecording(new MediaStream(tracks), opts);
    if (!audio || opts.signal?.aborted) return null;
    if ("untested" in audio) return audio;
    if (!stream.getVideoTracks().length) return { audio: audio.mimeType, ...(audio.slowStop && { slowStop: true }) };
    const video = await sampleRecording(stream, opts);
    if (!video || opts.signal?.aborted) return null;
    if ("untested" in video) return video;
    return { audio: audio.mimeType, video: video.mimeType, ...((audio.slowStop || video.slowStop) && { slowStop: true }) };
  } catch { return null; }
}

/** Call-only is an explicit guest choice when recording checks fail, not a fallback for other blockers. */
export function callOnlyAvailability(input: {
  role: string; solo?: boolean; sample: string; status: string; hasStream: boolean; hasClock: boolean; joining: boolean;
  checks: readonly { id: string; tone: string }[];
}): { offered: boolean; allowed: boolean } {
  const recordingFailure = input.sample === "failed" || input.sample === "untested" || input.checks.some(c => c.tone === "danger" && (c.id === "recorder" || c.id === "storage-api"));
  const offered = input.role === "guest" && !input.solo && recordingFailure;
  const allowed = offered && input.status === "live" && input.hasStream && input.hasClock && !input.joining
    && !input.checks.some(c => c.tone === "danger" && c.id !== "recorder" && c.id !== "storage-api");
  return { offered, allowed };
}
