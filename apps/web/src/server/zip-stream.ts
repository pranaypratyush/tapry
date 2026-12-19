export const ZIP_IDLE_MS = 15 * 60 * 1000;
export const ZIP_MAX_MS = 24 * 60 * 60 * 1000;
const ZIP_RENEW_MS = 2 * 60 * 1000;

/** Keep the lease current only while the response consumer is reading bytes. */
export function zipDownloadBody(
  zip: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  stopReads: AbortController,
  release: () => Promise<void>,
  renew: (idleRemainingMs: number) => Promise<boolean>,
  started: number,
) {
  const reader = zip.getReader();
  const absoluteDeadline = started + ZIP_MAX_MS;
  let protectedUntil = started + ZIP_IDLE_MS;
  let lastWrite: number | undefined;
  let savedWrite: number | undefined;
  let renewing = false;
  let expiryTimer: ReturnType<typeof setTimeout>;
  let renewTimer: ReturnType<typeof setInterval>;
  let released: Promise<void> | undefined;
  let onAbort: () => void;

  const finish = () => {
    clearTimeout(expiryTimer);
    clearInterval(renewTimer);
    return released ??= release();
  };
  const stop = (reason: unknown) => {
    signal.removeEventListener("abort", onAbort);
    stopReads.abort(reason);
    void reader.cancel(reason).catch(() => {});
    return finish();
  };
  const checkExpiry = () => {
    const now = performance.now();
    if (now >= absoluteDeadline) stopReads.abort(new Error("ZIP download exceeded 24 hours"));
    else if (now >= protectedUntil) stopReads.abort(new Error("ZIP download stalled"));
  };
  const armExpiry = () => {
    checkExpiry();
    if (!signal.aborted && !released) {
      expiryTimer = setTimeout(armExpiry, Math.ceil(Math.min(absoluteDeadline, protectedUntil) - performance.now()));
    }
  };

  const refresh = async () => {
    if (renewing || lastWrite === undefined || lastWrite === savedWrite) return;
    checkExpiry();
    if (signal.aborted) return;
    const writtenAt = lastWrite;
    const until = writtenAt + ZIP_IDLE_MS;
    try {
      renewing = true;
      const ok = await renew(until - performance.now());
      if (released) return;
      checkExpiry();
      if (signal.aborted) return;
      if (!ok) throw new Error("ZIP download lease expired");
      // Use the observed write time. A slow database round trip cannot extend it.
      protectedUntil = until;
    } catch (err) {
      stopReads.abort(err);
    } finally {
      savedWrite = writtenAt;
      renewing = false;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        controller.error(signal.reason);
        void stop(signal.reason);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      armExpiry();
      if (signal.aborted) return;
      renewTimer = setInterval(refresh, ZIP_RENEW_MS);
    },
    async pull(controller) {
      try {
        checkExpiry();
        if (signal.aborted) return;
        const chunk = await reader.read();
        checkExpiry();
        if (signal.aborted) return;
        if (!chunk.done) {
          controller.enqueue(chunk.value);
          if (chunk.value.byteLength > 0) {
            lastWrite = performance.now();
            // A write near expiry can't wait for the next periodic refresh.
            if (protectedUntil - lastWrite <= ZIP_RENEW_MS) void refresh();
          }
        } else {
          await finish();
          signal.removeEventListener("abort", onAbort);
          if (!signal.aborted) controller.close();
        }
      } catch (err) {
        if (!signal.aborted) controller.error(err);
        await stop(err);
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 });
}
