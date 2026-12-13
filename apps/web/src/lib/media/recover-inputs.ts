import { withoutDeviceIds } from "./media";

const RETRY_MS = 3_000;
const MAX_RETRY_MS = 30_000;
const MAX_REACQUIRES_PER_TAKE = 3;
const TEMPORARY_ERRORS = new Set(["NotReadableError", "AbortError", "NotFoundError", "OverconstrainedError"]);
const retryDelay = (step: number) => Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** step);

/** Reacquire only a track that ended. The room keeps ownership of the capture stream. */
export function watchInputRecovery(
  stream: MediaStream,
  devices: MediaDevices,
  constraints: MediaStreamConstraints,
  onReplacement: () => void,
  onError: (error: unknown) => void,
  recordingId: string | null = null,
) {
  const watched = new Map<MediaStreamTrack, () => void>();
  const pending = new Set<MediaStreamTrack>();
  const retryAfterPending = new Set<MediaStreamTrack>();
  const timers = new Map<MediaStreamTrack, ReturnType<typeof setTimeout>>();
  const budgets = {
    audio: { replacements: 0, failures: 0, nextAt: 0, limitReported: false },
    video: { replacements: 0, failures: 0, nextAt: 0, limitReported: false },
  };
  let disposed = false;

  const replace = async (old: MediaStreamTrack) => {
    if (disposed || old.readyState !== "ended" || pending.has(old)) return;
    const kind = old.kind === "audio" ? "audio" : "video";
    const requested = constraints[kind];
    if (!requested) return;
    const budget = budgets[kind];
    if (recordingId && budget.replacements >= MAX_REACQUIRES_PER_TAKE) {
      if (!budget.limitReported) {
        budget.limitReported = true;
        onError(new Error(`The ${kind === "audio" ? "microphone" : "camera"} could not stay connected. Check the device before the next take.`));
      }
      return;
    }
    const wait = budget.nextAt - Date.now();
    if (wait > 0) {
      if (!timers.has(old)) {
        timers.set(old, setTimeout(() => {
          timers.delete(old);
          void replace(old);
        }, wait));
      }
      return;
    }
    const request = { audio: false, video: false, [kind]: requested };
    clearTimeout(timers.get(old));
    timers.delete(old);
    pending.add(old);
    let retry = false;
    try {
      const captured = await devices.getUserMedia(request)
        .catch((error: unknown) => {
          if (disposed || !["NotFoundError", "OverconstrainedError"].includes((error as Error)?.name)) throw error;
          return devices.getUserMedia(withoutDeviceIds(request));
        });
      const replacement = captured.getTracks().find((track) => track.kind === kind && track.readyState === "live");
      for (const track of captured.getTracks()) {
        if (track !== replacement) track.stop();
      }
      if (!replacement) throw new DOMException(`No live ${kind} input was returned`, "NotReadableError");
      if (disposed || !stream.getTracks().includes(old)) {
        replacement.stop();
        return;
      }
      replacement.enabled = old.enabled;
      const ended = watched.get(old)!;
      old.removeEventListener("ended", ended);
      watched.delete(old);
      stream.removeTrack(old);
      stream.addTrack(replacement);
      budget.nextAt = Date.now() + retryDelay(budget.replacements);
      budget.replacements++;
      budget.failures = 0;
      watch(replacement);
      onReplacement();
    } catch (error) {
      if (!disposed && watched.has(old)) {
        budget.nextAt = Date.now() + retryDelay(budget.failures);
        budget.failures++;
        onError(error);
        // A phone interruption can end without a devicechange or visibilitychange event.
        retry = TEMPORARY_ERRORS.has((error as Error)?.name);
      }
    } finally {
      pending.delete(old);
      const changed = retryAfterPending.delete(old);
      if ((retry || changed) && watched.has(old)) void replace(old);
    }
  };

  const watch = (track: MediaStreamTrack) => {
    const ended = () => void replace(track);
    watched.set(track, ended);
    track.addEventListener("ended", ended);
    if (track.readyState === "ended") ended();
  };
  const retry = () => {
    for (const track of watched.keys()) {
      if (pending.has(track)) retryAfterPending.add(track);
      else void replace(track);
    }
  };
  const visible = () => { if (!document.hidden) retry(); };
  for (const track of stream.getTracks()) watch(track);
  devices.addEventListener("devicechange", retry);
  document.addEventListener("visibilitychange", visible);
  return () => {
    disposed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    devices.removeEventListener("devicechange", retry);
    document.removeEventListener("visibilitychange", visible);
    for (const [track, ended] of watched) track.removeEventListener("ended", ended);
  };
}
