/** A local measurement from actual delivered camera frames, never a requested constraint. */
export type CameraCadence = { fps: number; width: number; height: number } |
  { fps: 0; width: null; height: null };

type Frame = { timestamp: number; displayWidth: number; displayHeight: number; close(): void };
type Processor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<Frame> };

/** Read a short, bounded sample from a disposable camera clone. Unsupported means unknown. */
export async function sampleCameraCadence(track: MediaStreamTrack, opts: { durationMs?: number; signal?: AbortSignal } = {}): Promise<CameraCadence | null> {
  const ProcessorClass = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: Processor }).MediaStreamTrackProcessor;
  if (!ProcessorClass || opts.signal?.aborted) return null;
  let clone: MediaStreamTrack | undefined;
  let reader: ReadableStreamDefaultReader<Frame> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: () => void;
  const ended = new Promise<null>(resolve => { stop = () => resolve(null); });
  opts.signal?.addEventListener("abort", stop, { once: true });
  try {
    clone = track.clone();
    reader = new ProcessorClass({ track: clone }).readable.getReader();
    timer = setTimeout(stop, Math.min(5000, Math.max(500, opts.durationMs ?? 3000)));
    const sampleStarted = performance.now();
    let first: number | undefined;
    let last: number | undefined;
    let firstArrival = 0;
    let lastArrival = 0;
    let count = 0;
    let width = 0, height = 0;
    while (true) {
      const pending = reader.read();
      const next = await Promise.race([pending, ended]);
      if (!next) {
        // A frame that wins after the deadline must still be released.
        void pending.then(result => { if (!result.done) result.value.close(); }).catch(() => {});
        break;
      }
      if (next.done) {
        if (count === 0) return null;
        break;
      }
      const frame = next.value;
      try {
        if (!Number.isFinite(frame.timestamp) || frame.timestamp < 0 || (last !== undefined && frame.timestamp <= last)) return null;
        lastArrival = performance.now();
        if (first === undefined) {
          first = frame.timestamp;
          firstArrival = lastArrival;
        }
        last = frame.timestamp;
        width = frame.displayWidth;
        height = frame.displayHeight;
        count++;
      } finally { frame.close(); }
      if (count >= 300) break;
    }
    if (opts.signal?.aborted) return null;
    if (count === 0) return { fps: 0, width: null, height: null };
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    if (count === 1) return { fps: 0, width, height };
    if (first === undefined || last === undefined || last <= first) return null;
    const frameSpan = (last - first) / 1000;
    const period = frameSpan / (count - 1);
    const leading = firstArrival - sampleStarted;
    const trailing = performance.now() - lastArrival;
    // The sample can open or close between frames. Count long gaps as stalls,
    // while allowing one normal frame interval at each edge.
    const edge = period * 1.5;
    const spanMs = Math.max(frameSpan, lastArrival - firstArrival + (leading > edge ? leading : 0) + (trailing > edge ? trailing : 0));
    return { fps: Math.round(((count - 1) * 1000 / spanMs) * 10) / 10, width, height };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", stop);
    if (reader) void reader.cancel().catch(() => {});
    clone?.stop();
  }
}
