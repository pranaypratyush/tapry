import { pickMimeType } from "@tapry/recorder";

const STOP_BUDGET_MS = 8000;
const FORMAT_BUDGET_MS = 9000;
const READBACK_BUDGET_MS = 2000;
type Sample = { mimeType: string } & ({ bytes: number; slowStop?: false } | { slowStop: true });

/** Only the chosen format and byte count leave this local test; sample media is discarded. */
export async function sampleRecording(stream: MediaStream, opts: { signal?: AbortSignal; sampleMs?: number; preferMp4?: boolean } = {}): Promise<Sample | null> {
  if (typeof MediaRecorder === "undefined" || opts.signal?.aborted || !stream.getAudioTracks().length) return null;
  const kind = stream.getVideoTracks().length ? "video" : "audio";
  const tried = new Set<string>();
  const endBy = Date.now() + FORMAT_BUDGET_MS;
  while (!opts.signal?.aborted && Date.now() < endBy) {
    let mimeType: string;
    try { mimeType = pickMimeType(kind, type => !tried.has(type) && MediaRecorder.isTypeSupported(type), { preferMp4: opts.preferMp4 }); }
    catch { return null; }
    tried.add(mimeType);
    const bytes = await trial(stream, mimeType, opts, endBy);
    // A recorder that started successfully can still be slow to deliver its final blob.
    // Keep its format, and tell the guest that this trial could not finish.
    if (bytes === "slow-stop") return { mimeType, slowStop: true };
    if (bytes !== null) return { mimeType, bytes };
  }
  return null;
}

async function trial(stream: MediaStream, mimeType: string, opts: { signal?: AbortSignal; sampleMs?: number }, endBy: number): Promise<number | "slow-stop" | null> {
  let recorder: MediaRecorder | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let stopRequested = false;
  const parts: Blob[] = [];
  let total = 0;
  let finish!: (result: "stopped" | "slow-stop" | "failed") => void;
  const done = new Promise<"stopped" | "slow-stop" | "failed">(resolve => { finish = resolve; });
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
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (opts.signal?.aborted) return null;
    recorder = new MediaRecorder(stream, { mimeType });
    recorder.addEventListener("dataavailable", onData);
    recorder.addEventListener("stop", onStop);
    recorder.addEventListener("error", onError);
    recorder.start();
    const clipMs = Math.min(2000, Math.max(250, opts.sampleMs ?? 1000));
    stopTimer = setTimeout(() => {
      deadline = setTimeout(() => finish("slow-stop"), Math.max(0, Math.min(STOP_BUDGET_MS, endBy - Date.now())));
      try {
        stopRequested = true;
        if (recorder?.state !== "inactive") recorder?.stop();
      } catch { finish("failed"); }
    }, Math.min(clipMs, Math.max(0, endBy - Date.now())));
    const result = await done;
    clearTimeout(deadline);
    if (opts.signal?.aborted || result === "failed") return null;
    if (result === "slow-stop") return result;
    if (opts.signal?.aborted || total === 0) return null;
    const timedOut = new Promise<null>(resolve => {
      deadline = setTimeout(() => resolve(null), Math.min(READBACK_BUDGET_MS, Math.max(0, endBy - Date.now())));
    });
    const data = await Promise.race([new Blob(parts).arrayBuffer(), timedOut, aborted]);
    return !opts.signal?.aborted && data && data.byteLength === total ? data.byteLength : null;
  } catch {
    return null;
  } finally {
    clearTimeout(stopTimer); clearTimeout(deadline);
    opts.signal?.removeEventListener("abort", onAbort);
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
export async function sampleRecordingPaths(stream: MediaStream, opts: { signal?: AbortSignal; sampleMs?: number; preferMp4?: boolean } = {}): Promise<{ audio: string; video?: string; slowStop?: true } | null> {
  const tracks = stream.getAudioTracks();
  if (!tracks.length || opts.signal?.aborted) return null;
  try {
    const audio = await sampleRecording(new MediaStream(tracks), opts);
    if (!audio || opts.signal?.aborted) return null;
    if (!stream.getVideoTracks().length) return { audio: audio.mimeType, ...(audio.slowStop && { slowStop: true }) };
    const video = await sampleRecording(stream, opts);
    if (!video || opts.signal?.aborted) return null;
    return { audio: audio.mimeType, video: video.mimeType, ...((audio.slowStop || video.slowStop) && { slowStop: true }) };
  } catch { return null; }
}

/** Call-only is an explicit guest choice when recording checks fail, not a fallback for other blockers. */
export function callOnlyAvailability(input: {
  role: string; solo?: boolean; sample: string; status: string; hasStream: boolean; hasClock: boolean; joining: boolean;
  checks: readonly { id: string; tone: string }[];
}): { offered: boolean; allowed: boolean } {
  const recordingFailure = input.sample === "failed" || input.checks.some(c => c.tone === "danger" && (c.id === "recorder" || c.id === "storage-api"));
  const offered = input.role === "guest" && !input.solo && recordingFailure;
  const allowed = offered && input.status === "live" && input.hasStream && input.hasClock && !input.joining
    && !input.checks.some(c => c.tone === "danger" && c.id !== "recorder" && c.id !== "storage-api");
  return { offered, allowed };
}
