// A crashed web process can retain retired objects only until the lease expires.
export const ZIP_DOWNLOAD_LEASE_MS = 6 * 60 * 60 * 1000;

/** Stop storage reads and release the database lease even if the ZIP iterator is between entries. */
export function zipDownloadBody(
  zip: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  stopReads: AbortController,
  release: () => Promise<void>,
) {
  const reader = zip.getReader();
  let released: Promise<void> | undefined;
  let onAbort: () => void;
  const finish = () => released ??= release();
  const stop = (reason: unknown) => {
    signal.removeEventListener("abort", onAbort);
    stopReads.abort(reason);
    void reader.cancel(reason).catch(() => {});
    return finish();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        controller.error(signal.reason);
        void stop(signal.reason);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (signal.aborted) return;
        if (!chunk.done) {
          controller.enqueue(chunk.value);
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
  });
}
