import { withoutDeviceIds } from "./media";

const RETRY_MS = 3_000;
const TEMPORARY_ERRORS = new Set(["NotReadableError", "AbortError", "NotFoundError", "OverconstrainedError"]);

/** Reacquire only a track that ended. The room keeps ownership of the capture stream. */
export function watchInputRecovery(
  stream: MediaStream,
  devices: MediaDevices,
  constraints: MediaStreamConstraints,
  onReplacement: () => void,
  onError: (error: unknown) => void,
) {
  const watched = new Map<MediaStreamTrack, () => void>();
  const pending = new Set<MediaStreamTrack>();
  const retryAfterPending = new Set<MediaStreamTrack>();
  const timers = new Map<MediaStreamTrack, ReturnType<typeof setTimeout>>();
  let disposed = false;

  const replace = async (old: MediaStreamTrack) => {
    if (disposed || old.readyState !== "ended" || pending.has(old)) return;
    const kind = old.kind === "audio" ? "audio" : "video";
    const requested = constraints[kind];
    if (!requested) return;
    const request = { audio: false, video: false, [kind]: requested };
    clearTimeout(timers.get(old));
    timers.delete(old);
    pending.add(old);
    try {
      let captured: MediaStream;
      try {
        captured = await devices.getUserMedia(request);
      } catch (error) {
        if (disposed || !["NotFoundError", "OverconstrainedError"].includes((error as Error)?.name)) throw error;
        captured = await devices.getUserMedia(withoutDeviceIds(request));
      }
      const replacement = captured.getTracks().find((track) => track.kind === kind && track.readyState === "live");
      for (const track of captured.getTracks()) {
        if (track !== replacement) track.stop();
      }
      if (!replacement) throw new Error(`No live ${kind} input was returned`);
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
      watch(replacement);
      onReplacement();
    } catch (error) {
      if (!disposed && watched.has(old)) {
        onError(error);
        // A phone interruption can end without a devicechange or visibilitychange event.
        if (TEMPORARY_ERRORS.has((error as Error)?.name)) {
          timers.set(old, setTimeout(() => void replace(old), RETRY_MS));
        }
      }
    } finally {
      pending.delete(old);
      if (retryAfterPending.delete(old) && watched.has(old)) void replace(old);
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
