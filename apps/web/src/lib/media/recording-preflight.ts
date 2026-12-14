import { pickMimeType } from "@tapry/recorder";

/** Only the chosen format and byte count leave this local test; sample media is discarded. */
export async function sampleRecording(stream: MediaStream, opts: { signal?: AbortSignal; sampleMs?: number; preferMp4?: boolean } = {}): Promise<{ mimeType: string; bytes: number } | null> {
  if (typeof MediaRecorder === "undefined" || opts.signal?.aborted || !stream.getAudioTracks().length) return null;
  const kind = stream.getVideoTracks().length ? "video" : "audio";
  const tried = new Set<string>();
  while (!opts.signal?.aborted && tried.size < 8) {
    let mimeType: string;
    try { mimeType = pickMimeType(kind, type => !tried.has(type) && MediaRecorder.isTypeSupported(type), { preferMp4: opts.preferMp4 }); }
    catch { return null; }
    tried.add(mimeType);
    const bytes = await trial(stream, mimeType, opts);
    if (bytes !== null) return { mimeType, bytes };
  }
  return null;
}

async function trial(stream: MediaStream, mimeType: string, opts: { signal?: AbortSignal; sampleMs?: number }): Promise<number | null> {
  let recorder: MediaRecorder | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const parts: Blob[] = [];
  let total = 0;
  let finish!: (ok: boolean) => void;
  const done = new Promise<boolean>(resolve => { finish = resolve; });
  let cancel!: () => void;
  const aborted = new Promise<null>(resolve => { cancel = () => resolve(null); });
  const onAbort = () => { finish(false); cancel(); };
  const onError = () => finish(false);
  const onStop = () => finish(true);
  const onData = (event: BlobEvent) => {
    total += event.data.size;
    if (total > 8 * 1024 * 1024) finish(false);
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
    stopTimer = setTimeout(() => { try { if (recorder?.state !== "inactive") recorder?.stop(); } catch { finish(false); } }, Math.min(2000, Math.max(250, opts.sampleMs ?? 1000)));
    const timedOut = new Promise<null>(resolve => { deadline = setTimeout(() => resolve(null), 4000); });
    if (!(await Promise.race([done, timedOut]))) return null;
    if (opts.signal?.aborted || total === 0) return null;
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
      try { if (recorder.state !== "inactive") recorder.stop(); } catch {}
    }
    parts.length = 0;
  }
}

/** Qualify the separate microphone recorder as well as the camera recorder. */
export async function sampleRecordingPaths(stream: MediaStream, opts: { signal?: AbortSignal; sampleMs?: number; preferMp4?: boolean } = {}): Promise<{ audio: string; video?: string } | null> {
  const tracks = stream.getAudioTracks();
  if (!tracks.length || opts.signal?.aborted) return null;
  try {
    const audio = await sampleRecording(new MediaStream(tracks), opts);
    if (!audio || opts.signal?.aborted) return null;
    if (!stream.getVideoTracks().length) return { audio: audio.mimeType };
    const video = await sampleRecording(stream, opts);
    if (!video || opts.signal?.aborted) return null;
    return { audio: audio.mimeType, video: video.mimeType };
  } catch { return null; }
}

/** Call-only is an explicit guest choice when recording checks fail, not a fallback for other blockers. */
export function callOnlyAvailability(input: {
  role: string; sample: string; status: string; hasStream: boolean; hasClock: boolean; joining: boolean;
  checks: readonly { id: string; tone: string }[];
}): { offered: boolean; allowed: boolean } {
  const recordingFailure = input.sample === "failed" || input.checks.some(c => c.tone === "danger" && (c.id === "recorder" || c.id === "storage-api"));
  const offered = input.role === "guest" && recordingFailure;
  const allowed = offered && input.status === "live" && input.hasStream && input.hasClock && !input.joining
    && !input.checks.some(c => c.tone === "danger" && c.id !== "recorder" && c.id !== "storage-api");
  return { offered, allowed };
}
