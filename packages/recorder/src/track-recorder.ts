import { CHUNK_SLICE_BYTES } from "./chunk-slicing.js";
import { pickMimeType } from "./codecs.js";
import { holdLock, trackLockName } from "./locks.js";
import type { ChunkMeta, ChunkStore, CompletedTrack, TrackInfo, TrackKind } from "./types.js";
import type { UploadQueue } from "./upload-queue.js";

export interface TrackRecorderOptions {
  sessionId: string;
  trackId: string;
  kind: TrackKind;
  stream: MediaStream;
  store: ChunkStore;
  queue: UploadQueue;
  /** Defaults to the best supported type for `kind`. */
  mimeType?: string;
  videoBitsPerSecond?: number;
  audioBitsPerSecond?: number;
  /** MediaRecorder timeslice. Default 4000 ms. */
  timesliceMs?: number;
  /** Maximum wait for a browser start event before using the start call time. */
  startTimeoutMs?: number;
  /** Server-clock time in ms (see packages/sync). Defaults to Date.now. */
  now?: () => number;
  /** Non-fatal problems: a chunk that could not be persisted, an unexpected stop. */
  onError?: (err: unknown) => void;
  /** MediaRecorder stopped by itself, after this track's chunks are safe. Start a new track to carry on. */
  onUnexpectedStop?: () => void;
  /** No chunk for this long counts as stalled and is reported through onError. Default 15000 ms; 0 turns it off. */
  stallMs?: number;
  /** Chunks are arriving again after a stall. */
  onRecovered?: () => void;
  /** Stored with the track and handed back to the transport, also after a crash. */
  meta?: Record<string, string>;
  /** Injection point for tests. */
  MediaRecorder?: typeof MediaRecorder;
}

export type TrackRecorderState = "idle" | "recording" | "stopping" | "stopped";

const STOP_TIMEOUT_MS = 30_000;

/**
 * Records one MediaStream to the local chunk store and hands each chunk to
 * the upload queue. Chunks are written strictly in order: a chunk is queued
 * for upload only after it is durable locally.
 */
export class TrackRecorder {
  state: TrackRecorderState = "idle";
  mimeType = "";

  private opts: TrackRecorderOptions;
  private now: () => number;
  private recorder?: MediaRecorder;
  private info?: TrackInfo;
  private seq = 0;
  private lastTs = 0;
  private writes: Promise<void> = Promise.resolve();
  private finished?: Promise<CompletedTrack>;
  private finish?: (interrupted?: boolean) => void;
  private stopTimer?: ReturnType<typeof setTimeout>;
  private releaseLock: () => void = () => {};
  private watchdog?: ReturnType<typeof setInterval>;
  private lastDataAt = 0;
  private stalled = false;
  private capacityWarned = false;

  constructor(opts: TrackRecorderOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  async start() {
    if (this.state !== "idle") throw new Error(`Cannot start a recorder in state "${this.state}"`);
    const { sessionId, trackId, kind, stream, store } = this.opts;
    const MR = this.opts.MediaRecorder ?? MediaRecorder;
    this.mimeType = this.opts.mimeType ?? pickMimeType(kind, (t) => MR.isTypeSupported(t));

    this.releaseLock = await holdLock(trackLockName(sessionId, trackId));
    const startedAt = this.now();
    this.info = { sessionId, trackId, kind, mimeType: this.mimeType, startedAt, ...(this.opts.meta && { meta: this.opts.meta }) };
    try {
      await store.putTrack(this.info);
    } catch (err) {
      this.releaseLock();
      throw err;
    }

    let startupSignalled = false;
    let startupFailed = false;
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    let detach: (() => void) | undefined;
    let rejectFinished: ((reason: unknown) => void) | undefined;
    try {
      const recorder = new MR(stream, {
        mimeType: this.mimeType,
        videoBitsPerSecond: this.opts.videoBitsPerSecond,
        audioBitsPerSecond: this.opts.audioBitsPerSecond,
      });
      this.recorder = recorder;
      let rejectStarted!: (reason: Error) => void;
      let resolveStarted!: (value: Promise<void>) => void;
      const started = new Promise<void>((resolve, reject) => {
        resolveStarted = resolve;
        rejectStarted = reject;
      });
      const failStartup = (message: string) => {
        if (startupSignalled || startupFailed) return;
        startupFailed = true;
        clearTimeout(startTimer);
        rejectStarted(new Error(message));
      };
      const signalStarted = (at: number) => {
        if (startupSignalled || startupFailed) return;
        startupSignalled = true;
        clearTimeout(startTimer);
        const info = { ...this.info!, startedAt: at };
        this.info = info;
        this.lastTs = at;
        this.writes = this.writes.then(async () => {
          try { await store.putTrack(info); }
          catch (err) { this.opts.onError?.(err); }
        });
        resolveStarted(this.writes);
      };
      const onStart = () => signalStarted(this.now());
      const onData = (e: BlobEvent) => {
        if (!startupFailed) this.onData(e.data);
      };
      const onError = (e: Event) => {
        failStartup("MediaRecorder failed before starting");
        this.opts.onError?.(e);
      };
      const onStop = () => this.finish?.();
      const detachListeners = () => {
        this.finish = undefined;
        clearTimeout(startTimer);
        clearTimeout(this.stopTimer);
        recorder.removeEventListener("start", onStart);
        recorder.removeEventListener("dataavailable", onData);
        recorder.removeEventListener("error", onError);
        recorder.removeEventListener("stop", onStop);
      };
      detach = detachListeners;
      recorder.addEventListener("start", onStart, { once: true });
      recorder.addEventListener("dataavailable", onData);
      recorder.addEventListener("error", onError);
      recorder.addEventListener("stop", onStop);
      this.finished = new Promise((resolve, reject) => {
        rejectFinished = reject;
        this.finish = (interrupted = false) => {
          if (!startupSignalled) {
            failStartup("MediaRecorder stopped before starting");
            return;
          }
          detachListeners();
          resolve(this.finalize(interrupted));
        };
      });
      // A startup failure also settles any concurrent stop. There may be no stop caller.
      void this.finished.catch(() => {});

      this.lastTs = startedAt;
      // Mark active before waiting: a stop during the row write must restart this track.
      this.state = "recording";
      recorder.start(this.opts.timesliceMs ?? 4000);
      const fallbackStart = this.now();
      if (!startupSignalled && !startupFailed) {
        this.lastTs = fallbackStart;
        startTimer = setTimeout(() => signalStarted(fallbackStart), this.opts.startTimeoutMs ?? 3000);
      }
      await started;
    } catch (err) {
      startupFailed = true;
      detach?.();
      rejectFinished?.(err);
      if (this.recorder && this.recorder.state !== "inactive") {
        try { this.recorder.stop(); } catch {}
      }
      if (this.seq > 0) {
        // A browser can flush a chunk before reporting start. Close that piece, then let
        // the caller handle the startup error and decide whether to start another one.
        await this.finishTrack(true);
      } else {
        await this.writes;
        await store.deleteTrack(sessionId, trackId).catch(() => {});
        this.releaseLock();
      }
      this.finished = undefined;
      this.state = "stopped";
      throw err;
    }
    if (this.state !== "recording") return;
    this.lastDataAt = this.now();
    const stallMs = this.opts.stallMs ?? 15_000;
    if (stallMs > 0) {
      this.watchdog = setInterval(() => {
        if (this.stalled || this.state !== "recording" || this.now() - this.lastDataAt < stallMs) return;
        // Muted or camera off: some browsers encode nothing then, and silence is what the recording should hold.
        if (stream.getTracks().every((t) => !t.enabled)) return;
        this.stalled = true;
        this.opts.onError?.(new RecorderStalledError(trackId));
      }, Math.min(stallMs, 5_000));
    }
  }

  /** Stops recording. Resolves once every chunk is durable locally (upload continues in the queue). */
  stop(): Promise<CompletedTrack> {
    if (!this.finished) return Promise.reject(new Error("Recorder was never started"));
    if (this.state === "recording" && this.finish) {
      this.state = "stopping";
      this.stopTimer = setTimeout(() => this.finish?.(true), STOP_TIMEOUT_MS);
      // An inactive recorder may already have a stop event queued.
      try {
        if (this.recorder!.state !== "inactive") this.recorder!.stop();
      } catch {
        this.finish?.(true);
      }
    }
    return this.finished;
  }

  private onData(blob: Blob) {
    if (blob.size === 0) return;
    const endTs = this.now();
    this.lastDataAt = endTs;
    if (this.stalled) {
      this.stalled = false;
      this.opts.onRecovered?.();
    }
    const capacity = this.opts.queue.reserveCapture(blob.size, this.opts.kind);
    const startTs = this.lastTs;
    for (let offset = 0; offset < blob.size; offset += CHUNK_SLICE_BYTES) {
      const end = Math.min(offset + CHUNK_SLICE_BYTES, blob.size);
      const part = blob.slice(offset, end);
      const meta: ChunkMeta = {
        sessionId: this.opts.sessionId, trackId: this.opts.trackId, seq: this.seq++,
        startTs: startTs + Math.round((endTs - startTs) * offset / blob.size),
        endTs: startTs + Math.round((endTs - startTs) * end / blob.size),
        bytes: part.size,
      };
      this.writes = this.writes.then(() => this.persist(meta, part));
    }
    this.lastTs = endTs;
    if (capacity === "warning" && !this.capacityWarned) {
      this.capacityWarned = true;
      this.opts.onError?.(new Error("This device is running low on recording space. Recording may stop if data cannot be saved or uploaded."));
    }
    if (capacity === "full" && this.state === "recording") {
      this.opts.onError?.(new CaptureCapacityError());
      void this.stop();
    }
  }

  private async persist(meta: ChunkMeta, blob: Blob) {
    const { store, queue, onError } = this.opts;
    let data: ArrayBuffer;
    try {
      data = await blob.arrayBuffer();
    } catch (err) {
      queue.releaseCapture(meta.bytes, this.opts.kind);
      onError?.(new ChunkLostError(meta, err));
      return;
    }
    try {
      await store.putChunk(meta, data);
      if (store.volatile) queue.enqueue(meta, undefined, meta.bytes, this.opts.kind);
      else { queue.releaseCapture(meta.bytes, this.opts.kind); queue.enqueue(meta); }
    } catch (err) {
      // Disk full or storage evicted. Keep the chunk in memory and upload it
      // from there; it is lost only if the tab also dies before the upload.
      onError?.(new ChunkNotPersistedError(meta, err));
      queue.enqueue(meta, data, meta.bytes, this.opts.kind);
    }
  }

  private async finalize(interrupted: boolean): Promise<CompletedTrack> {
    clearInterval(this.watchdog);
    const unexpected = this.state === "recording";
    if (unexpected) {
      // MediaRecorder stopped by itself: device unplugged, permission revoked, track ended.
      this.opts.onError?.(new Error("Recording stopped unexpectedly"));
    } else if (interrupted) {
      this.opts.onError?.(new Error(`The ${this.opts.kind} recorder did not finish stopping. Captured chunks will keep uploading.`));
    }
    const info = await this.finishTrack(interrupted);
    if (unexpected) this.opts.onUnexpectedStop?.();
    return info;
  }

  private async finishTrack(interrupted: boolean): Promise<CompletedTrack> {
    await this.writes;
    const info: CompletedTrack = {
      ...this.info!,
      stoppedAt: interrupted ? this.lastTs : this.now(),
      lastSeq: this.seq - 1,
      ...(interrupted && { interrupted: true }),
    };
    try {
      await this.opts.store.putTrack(info);
    } catch (err) {
      // Not fatal: a later resume() treats the track as interrupted and still completes it.
      this.opts.onError?.(err);
    }
    this.opts.queue.finishTrack(info);
    void this.opts.queue.whenVolatileDrained(info.sessionId, info.trackId).then(this.releaseLock);
    this.state = "stopped";
    return info;
  }
}

export class ChunkNotPersistedError extends Error {
  constructor(
    readonly chunk: ChunkMeta,
    readonly cause: unknown,
  ) {
    super(`Chunk ${chunk.seq} of track ${chunk.trackId} could not be saved locally; uploading from memory`);
  }
}

export class RecorderStalledError extends Error {
  constructor(readonly trackId: string) {
    super("Recording seems to have stopped on this device. Check your microphone and camera, and reload the page if this stays.");
  }
}

export class ChunkLostError extends Error {
  constructor(
    readonly chunk: ChunkMeta,
    readonly cause: unknown,
  ) {
    super(`Chunk ${chunk.seq} of track ${chunk.trackId} could not be read from MediaRecorder`);
  }
}

/** Capture stopped before its unsaved backlog could grow without bound. */
export class CaptureCapacityError extends Error {
  constructor() { super("Recording stopped because this device could not save or upload data fast enough. Existing data will keep uploading."); }
}
