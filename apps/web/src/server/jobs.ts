import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { ffmpegFrameRate, filterTimeline, parseExportSelection, studioSettings, trackFilters, type ClipShape, type TrackFilters } from "@tapry/shared";
import {
  cleanupTemporaryDirectories,
  makeTemporaryDirectory,
  withTemporaryJob,
  CancelledError,
  concatChunks,
  FfmpegError,
  isStorageFailure,
  mergeSpeakers,
  PODCAST_LOUDNESS,
  probeStreams,
  renderRecording,
  run as runFfmpeg,
  type FilterFailure,
  type MaskInput,
  type SkippedTrack,
  toDocx,
  toSrt,
  toTxt,
  toVtt,
  transcribeAudio,
  type HttpAsrOptions,
  type SpeakerTranscript,
  type TrackInput,
  type VideoEncoder,
  type WhisperOptions,
  withCancel,
  throwIfCancelled,
  currentCancelSignal,
} from "@tapry/worker";

/** How often a running job looks for its host's "stop". */
const CANCEL_CHECK_MS = 3000;
const PURGE_VERIFY_TIMEOUT_MS = 10_000;
import { EXPIRY_NOTICE_MS, planOfRecording, planRetention, warnExpiring } from "./billing";
import { videoLogo } from "./brand";
import type { Db, Queryable } from "./db";
import { isApiError } from "./errors";
import { captionsAss, clipArgs, clipFileName, queueClips, shapedClipArgs } from "./clips";
import { parseVtt, type Cue } from "./library";
import { newId } from "./ids";
import { deliverWebhooks, emitWebhook } from "./integrations";
import { NOTES_ERROR_TEXT, NOTES_FILE, NOTES_MAX_CHARS, NotesError, notesModelFor, notesModels, queueNotes, type NotesConfig, type NotesModel } from "./notes";
import { deleteRecordingIn, retireProcessingOutputs, PROCESSING_STOPPED_TEXT, type DeferredGuestVideoWork, type PublishedGuestVideoRecipe, type QueuedExportRecipe, type RecordingProgress } from "./processing";
import { sendDueRecaps, sweepRecaps, type RecapMail } from "./recap";
import { probeStorage } from "./storage-probe";
import { APP_VERSION, freeBytes, gatherWorkerInfo, type WorkerInfo } from "./worker-info";

/** "Sam - audio.wav" or "Sam - audio.flac" → the speaker. */
const AUDIO_SUFFIX = / - audio\.(wav|flac)$/;
/** "Sam - audio (original).wav": the same person before noise removal, never a second speaker. */
const ORIGINAL_AUDIO = / - audio \(original\)\.(wav|flac)$/;

/** How often a cloud runner looks for recordings whose keeping time is over. */
const EXPIRY_SWEEP_MS = 10 * 60_000;

/** How often a runner says it's alive (the health page calls it gone after 3 missed beats). */
export const HEARTBEAT_MS = 30_000;
/** How often a runner checks that the server's storage still takes writes. */
export const STORAGE_CHECK_MS = 5 * 60_000;
import { UPLOAD_URL_TTL_S, type Storage } from "./storage";

export interface JobRunnerOptions {
  ffmpeg: string;
  ffprobe: string;
  deferredGuestVideo?: boolean;
  /** Connection URL used only to scope temporary-file ownership. */
  databaseUrl?: string;
  videoEncoder?: VideoEncoder;
  videoHwaccel?: "none" | "cuda";
  /** How often to look for work when nothing kicked us. */
  pollMs?: number;
  maxAttempts?: number;
  /**
   * A claimed job whose worker stops renewing the lock becomes eligible for recovery after
   * this long (crash, kill -9, lost machine), up to the attempt limit.
   */
  lockMs?: number;
  /** Delete a recording's original uploads this long after it's processed. Unset: keep them. */
  rawRetentionMs?: number;
  /**
   * Tapry Cloud: each host's plan says how long originals and finished files are kept
   * (instead of rawRetentionMs), and recordings past their time are deleted.
   */
  cloud?: boolean;
  /** Inside the web server, or a separate worker process (shown on the admin health page). */
  kind?: "inprocess" | "worker";
  /** Called after every poll; the standalone worker uses it as its health heartbeat. */
  onPoll?: () => void;
  /** Something changed for this session (status shown to the host). */
  onChange?: (sessionId: string) => void;
  /** Font file for names on the combined video. Unset: found automatically. */
  font?: string;
  /** Transcription; leave out to turn it off. */
  whisper?: Omit<WhisperOptions, "ffmpeg" | "durationMs">;
  httpAsr?: Omit<HttpAsrOptions, "ffmpeg" | "durationMs">;
  /**
   * A deleted recording's files are purged at once and again this long after, once every
   * upload URL signed before the delete has expired. Default: upload URL lifetime + 1 min.
   */
  purgeRepeatMs?: number;
  /** Guests' recap emails; leave out when the server doesn't send email. */
  mail?: RecapMail | null;
  /** How webhooks are sent (tests). */
  webhookFetch?: typeof fetch;
  /** AI notes: the models this server may use. Left out: no notes. */
  notes?: NotesConfig;
  /** The notes models themselves, instead of building them from `notes` (tests). */
  notesModels?: { local: NotesModel | null; outside: NotesModel | null };
}

type JobType = "process_recording" | "transcribe_recording" | "purge_recording" | "purge_raw" | "notes_recording" | "clip_recording";
type MediaJobType = Exclude<JobType, "purge_recording" | "purge_raw" | "notes_recording" | "clip_recording">;

interface JobRow {
  id: string;
  type: JobType;
  recording_id: string;
  attempts: number;
  locked_until: string;
  renewing?: Promise<void>;
  checkingLease?: boolean;
  claimedAt?: string;
}

/** Hash connection endpoint and database, never credentials; unknown URLs disable owned cleanup. */
export function scratchInstance(databaseUrl?: string): string | null {
  try {
    const value = databaseUrl ?? "pglite://.data/pglite";
    const url = new URL(value);
    if (url.protocol === "pglite:") {
      const path = value.slice("pglite://".length);
      return !path || path === "memory" ? null : createHash("sha256").update(`pglite:${resolve(path)}`).digest("hex");
    }
    if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
        !url.hostname || !url.pathname || url.pathname === "/" ||
        ["host", "hostaddr", "port", "dbname", "database"].some((key) => url.searchParams.has(key))) return null;
    return createHash("sha256").update(`postgres://${url.hostname}:${url.port || "5432"}${url.pathname}`).digest("hex");
  } catch { return null; }
}

export async function temporaryClaimRemovable(db: Queryable, owner: { jobId: string; claimedAt: string }): Promise<boolean> {
  if (owner.jobId.startsWith("deferred:")) {
    const [, recordingId, revision, guestId] = owner.jobId.split(":");
    if (!recordingId || !revision || !guestId || !/^\d+$/.test(revision)) return false;
    const [row] = await db.query<{ removable: boolean }>(
      `SELECT (coalesce(locked_until, claimed_at, '-infinity'::timestamptz) < now() - interval '10 minutes'
                OR (claimed_at <> $4::timestamptz AND claimed_at < now() - interval '10 minutes')) AS removable
       FROM deferred_guest_video_work WHERE recording_id = $1 AND expected_revision = $2 AND guest_id = $3`,
      [recordingId, Number(revision), guestId, owner.claimedAt],
    );
    return !row || row.removable === true;
  }
  const rows = await db.query<{ removable: boolean }>(
    `SELECT ((status = 'running' AND run_after <> $2::timestamptz AND run_after < now() - interval '10 minutes')
             OR coalesce(locked_until, finished_at, '-infinity'::timestamptz) < now() - interval '10 minutes') AS removable
     FROM jobs WHERE id = $1`, [owner.jobId, owner.claimedAt],
  );
  return rows.length === 0 || rows[0]?.removable === true;
}

interface RecordingRow {
  id: string;
  session_id: string;
  started_at: number;
  stopped_at: number | null;
  settings: unknown;
}

type DeferredGuestVideoJob = DeferredGuestVideoWork & Omit<RecordingRow, "settings"> & {
  attempts: number;
  staged_key: string | null;
};

type DeferredGuestVideoClaim = DeferredGuestVideoJob & { claimed_at: string };

const DEFERRED_WORK_KEY = "recording_id = $1 AND expected_revision = $2 AND guest_id = $3";
const DEFERRED_WORK_OWNER = `${DEFERRED_WORK_KEY} AND state = 'running' AND attempts = $4 AND claimed_at = $5::timestamptz`;
const DEFERRED_WORK_CLAIM = `${DEFERRED_WORK_OWNER} AND locked_until > clock_timestamp()`;

interface RenderChunk {
  track_id: string;
  seq: number;
  storage_key: string;
  end_ts: number;
  bytes: string | number;
}

class ProcessingClaimLost extends Error {}
class InsufficientScratchSpace extends Error {}

/** Which recordings column shows a job type's progress. */
const STATUS_COLUMN: Record<MediaJobType, "processing" | "transcript"> = {
  process_recording: "processing",
  transcribe_recording: "transcript",
};

/**
 * Takes jobs from Postgres: process_recording (chunks → files) and transcribe_recording
 * (per-person WAVs → transcript). Several
 * runners (processes, machines) can share one database: claims use SKIP LOCKED.
 */
export class JobRunner {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private stopped = false;
  private kicked = false;
  private current: JobRow | null = null;
  private deferredCurrent: DeferredGuestVideoClaim | null = null;
  private active: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private shuttingDown = false;
  private pendingClaim: Promise<JobRow | null> | null = null;
  private abandoned: JobRow | null = null;
  private beat: ReturnType<typeof setInterval> | undefined;
  private info: Promise<WorkerInfo> | undefined;
  private nextRecapSweep = 0;
  private nextExpirySweep = 0;
  private nextTemporarySweep = 0;
  private temporarySweep: Promise<void> | null = null;
  /** This runner in the `workers` table. */
  readonly id = newId("wrk");

  constructor(
    private db: Db,
    private storage: Storage,
    private opts: JobRunnerOptions,
  ) {}

  start() {
    this.stopped = false;
    this.sweepTemporary();
    this.schedule(0);
    void this.heartbeat();
    clearInterval(this.beat);
    this.beat = setInterval(() => void this.heartbeat(), HEARTBEAT_MS);
  }

  private sweepTemporary() {
    if (this.temporarySweep || Date.now() < this.nextTemporarySweep) return;
    const instance = scratchInstance(this.opts.databaseUrl);
    if (!instance) return;
    this.nextTemporarySweep = Date.now() + EXPIRY_SWEEP_MS;
    this.temporarySweep = cleanupTemporaryDirectories(tmpdir(), (this.opts.lockMs ?? 10 * 60_000) + 10 * 60_000, instance,
      (owner) => temporaryClaimRemovable(this.db, owner),
    ).catch((err) => console.error("[worker] temporary cleanup failed:", err)).finally(() => { this.temporarySweep = null; });
  }

  /** Stop taking new jobs. A job already running finishes. */
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.beat);
    void this.db.query("DELETE FROM workers WHERE id = $1", [this.id]).catch(() => {});
  }

  /** "Alive, and this is what I can do": read by the admin health page. Best effort. */
  async heartbeat() {
    this.sweepTemporary();
    try {
      const info = await (this.info ??= gatherWorkerInfo({
        ffmpeg: this.opts.ffmpeg, ffprobe: this.opts.ffprobe, whisper: this.opts.whisper, httpAsr: this.opts.httpAsr,
      }));
      const current = { ...info, tmpFreeBytes: await freeBytes(), storage: await this.checkStorage() };
      await this.db.query(
        `INSERT INTO workers (id, kind, version, info) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET info = EXCLUDED.info, version = EXCLUDED.version, seen_at = now()`,
        [this.id, this.opts.kind ?? "worker", APP_VERSION, JSON.stringify(current)],
      );
      await this.db.query("DELETE FROM workers WHERE seen_at < now() - interval '1 day'");
    } catch (err) {
      console.error("[worker] heartbeat failed:", String(err));
    }
  }

  /**
   * The server's storage, checked with a small write every STORAGE_CHECK_MS (every beat while
   * it fails, so the all-clear comes quickly). Storage that refuses writes means no recording
   * can arrive, and nothing else on the server would notice: uploads go from browsers straight
   * to storage (studio.tapry.app refused every upload for 16 hours unseen, 16 Nov 2026).
   */
  private async checkStorage(): Promise<WorkerInfo["storage"]> {
    const last = this.storageState;
    const now = Date.now();
    if (last && last.ok && now - last.at < STORAGE_CHECK_MS) return last;
    const result = await probeStorage(this.storage);
    const next = result.ok
      ? { ok: true, at: now }
      : { ok: false, at: now, since: last && !last.ok ? (last.since ?? now) : now, error: result.error.slice(0, 200) };
    if (!result.ok && (!last || last.ok)) console.error("[worker] storage is refusing writes:", next.error);
    if (result.ok && last && !last.ok) console.log("[worker] storage is taking writes again");
    this.storageState = next;
    return next;
  }
  private storageState: WorkerInfo["storage"] = null;

  /**
   * For a worker process that is about to exit: stop, and hand a running job straight back
   * to the queue (not as a failed attempt) so another worker starts it now, instead of
   * waiting for the lock to expire. Rendering is idempotent, so redoing it is safe.
   */
  async shutdown() {
    this.stop();
    this.shuttingDown = true;
    this.abort?.abort();
    const deadline = Date.now() + 8000;
    if (this.pendingClaim) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const claimed = await Promise.race([
        this.pendingClaim.then(() => true, () => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); }),
      ]);
      clearTimeout(timer);
      if (!claimed) return null;
    }
    const job = this.current ?? this.abandoned;
    const active = this.active;
    if (!job && !active) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      (active ?? Promise.resolve()).then(() => true, () => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); }),
    ]);
    clearTimeout(timer);
    if (!job) {
      if (!finished && this.deferredCurrent) await this.releaseDeferredAttempt(this.deferredCurrent, false);
      return null;
    }
    const clipClaim = job.type === "clip_recording" ? job.claimedAt : null;
    if (!finished) {
      // Keep the lock, but don't charge a graceful stop against the crash ceiling.
      await this.db.query(
        `UPDATE jobs SET attempts = GREATEST(attempts - 1, 0)
         WHERE id = $1 AND status = 'running' AND attempts = $2
           AND ($3::timestamptz IS NULL OR (run_after = $3::timestamptz AND locked_until > clock_timestamp()))`,
        [job.id, job.attempts, clipClaim],
      );
      return null;
    }
    return this.db.transaction(async (tx) => {
      const released = await tx.query<{ id: string }>(
        `UPDATE jobs SET status = 'queued', locked_until = NULL, finished_at = now(), run_after = now(), attempts = GREATEST(attempts - 1, 0)
         WHERE id = $1 AND status = 'running' AND attempts = $2
           AND ($3::timestamptz IS NULL OR (run_after = $3::timestamptz AND locked_until > clock_timestamp()))
         RETURNING id`,
        [job.id, job.attempts, clipClaim],
      );
      if (!released.length) return null;
      if (job.type === "notes_recording") {
        await tx.query("UPDATE recordings SET notes = 'queued' WHERE id = $1", [job.recording_id]);
      } else if (job.type !== "clip_recording" && job.type !== "purge_recording" && job.type !== "purge_raw") {
        await tx.query(`UPDATE recordings SET ${STATUS_COLUMN[job.type]} = 'queued' WHERE id = $1`, [job.recording_id]);
      }
      return job.id;
    });
  }

  /** Look for work now (a job was just queued). */
  kick() {
    if (this.busy) this.kicked = true;
    else this.schedule(0);
  }

  /** Process queued jobs until none are left. Exposed for tests and the CLI. */
  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      do {
        this.kicked = false;
        while (!this.stopped) {
          this.pendingClaim = this.claim();
          const job = await this.pendingClaim;
          this.pendingClaim = null;
          if (!job) {
            if (!this.opts.deferredGuestVideo || this.stopped) break;
            this.abort = new AbortController();
            let worked = false;
            try {
              this.active = withCancel(this.abort.signal, async () => { worked = await this.processDeferredGuestVideo(); });
              await this.active;
            } catch (err) {
              // Leave a failed database or cleanup operation for the next poll.
              console.error("[worker] deferred guest video pass failed:", String(err));
            } finally {
              this.active = null;
              this.abort = null;
              this.deferredCurrent = null;
            }
            if (!worked) break;
            continue;
          }
          if (this.stopped) {
            this.abandoned = job;
            break;
          }
          this.current = job;
          const { id, attempts } = job;
          const lockSeconds = this.lockSeconds();
          const current = job;
          // Every job holds a renewable lease, including long storage and clip work.
          const renew = setInterval(() => {
            if (current.renewing || current.checkingLease) return;
            // Raw retention carries the exact lease through both publication checks.
            const lease = current.type === "purge_raw" ? current.locked_until : null;
            const clipClaim = current.type === "clip_recording" ? current.claimedAt : null;
            current.renewing = this.db.query<{ locked_until: string }>(
              `UPDATE jobs SET locked_until = now() + make_interval(secs => $2)
               WHERE id = $1 AND status = 'running' AND attempts = $3
                 AND ($4::timestamptz IS NULL OR locked_until = $4::timestamptz)
                 AND ($5::timestamptz IS NULL OR (run_after = $5::timestamptz AND locked_until > clock_timestamp()))
               RETURNING locked_until::text AS locked_until`,
              [id, lockSeconds, attempts, lease, clipClaim],
            ).then(([row]) => {
              if (row) current.locked_until = row.locked_until;
            }).catch((err) => {
              console.error(`[worker] could not renew the lock on ${id}`, err);
            }).finally(() => { current.renewing = undefined; });
          }, Math.min(60_000, (lockSeconds * 1000) / 3));
          try {
            this.abort = new AbortController();
            this.active = withTemporaryJob(
              { jobId: job.id, attempts: job.attempts, claimedAt: job.claimedAt ?? "", instance: scratchInstance(this.opts.databaseUrl) ?? "" },
              () => withCancel(this.abort!.signal, () => this.process(job)),
            );
            await this.active;
          } finally {
            clearInterval(renew);
            this.active = null;
            this.abort = null;
            this.current = null;
          }
        }
        if (!this.stopped) await this.sweepProcessingOutputs()
          .catch((err) => console.error("[worker] processing output sweep failed:", String(err)));
        if (!this.stopped) await this.sweepDeferredStages()
          .catch((err) => console.error("[worker] deferred guest stage sweep failed:", String(err)));
        if (!this.stopped) await this.recaps();
        if (!this.stopped) await deliverWebhooks(this.db, this.opts.webhookFetch).catch((err) => console.error("[webhooks] failed:", err instanceof Error ? err.name : "unknown"));
        if (!this.stopped) await this.expire();
      } while (this.kicked && !this.stopped);
    } finally {
      this.busy = false;
    }
  }

  /** Email is never why a recording's work stops: a problem here waits for the next poll. */
  private async recaps() {
    try {
      if (this.opts.mail) await sendDueRecaps(this.db, this.opts.mail);
      if (Date.now() >= this.nextRecapSweep) {
        this.nextRecapSweep = Date.now() + 3_600_000;
        await sweepRecaps(this.db);
      }
    } catch (err) {
      console.error("[recap] failed:", err instanceof Error ? err.name : "unknown");
    }
  }

  /**
   * Tapry Cloud: delete recordings whose plan's keeping time is over (`keep_until`), the same
   * way a host deletes one. Never one that is still recording or being processed: it waits.
   */
  private async expire() {
    // Every server: a studio can set its own keeping time. Tapry Cloud adds the plans'.
    if (Date.now() < this.nextExpirySweep) return;
    this.nextExpirySweep = Date.now() + EXPIRY_SWEEP_MS;
    try {
      // Where the server sends email, the host is told first, and a recording goes only once
      // that warning is a day old: a mail problem delays deleting, never the other way round.
      const mail = this.opts.mail;
      if (mail && this.opts.cloud) await warnExpiring(this.db, mail);
      // Without Tapry Cloud there are no plans: a date only counts where the studio itself
      // asks for recordings to be deleted (a date left over from a plan is never acted on).
      const due = await this.db.query<{ id: string; session_id: string }>(
        `SELECT r.id, r.session_id FROM recordings r JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id
         WHERE r.keep_until IS NOT NULL AND r.keep_until < now() AND r.deleted_at IS NULL AND r.status = 'stopped'
           AND ($2::boolean OR (st.settings->>'deleteAfterDays') IS NOT NULL)
           AND ($1::float8 IS NULL OR r.expiry_warned_at < now() - make_interval(secs => $1::float8))
         ORDER BY r.keep_until LIMIT 50`,
        [mail && this.opts.cloud ? EXPIRY_NOTICE_MS / 1000 : null, !!this.opts.cloud],
      );
      for (const r of due) {
        try {
          await this.db.transaction((tx) => deleteRecordingIn(tx, r.id));
          console.log(`[worker] deleted ${r.id}: its keeping time is over`);
          this.kicked = true; // the purge job
          this.opts.onChange?.(r.session_id);
        } catch (err) {
          if (!isApiError(err)) throw err; // busy: next sweep
        }
      }
    } catch (err) {
      console.error("[worker] expiry sweep failed:", String(err));
    }
  }

  /** Queue the processing asked for while a run was under way. */
  private async rerunIfRequested(recordingId: string, db: Queryable) {
    const again = await db.query("UPDATE recordings SET rerun_requested = false WHERE id = $1 AND rerun_requested RETURNING id", [recordingId]);
    if (again.length === 0) return;
    await db.query(
      `INSERT INTO jobs (id, type, recording_id) VALUES ($1, 'process_recording', $2)
       ON CONFLICT (recording_id, type) WHERE status IN ('queued', 'running') DO NOTHING`,
      [newId("job"), recordingId],
    );
    await db.query("UPDATE recordings SET processing = 'queued', processing_error = NULL WHERE id = $1", [recordingId]);
    this.kicked = true;
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      try {
        await this.drain();
        this.opts.onPoll?.();
      } catch (err) {
        console.error("[worker] poll failed", err);
      }
      this.schedule(this.opts.pollMs ?? 5000);
    }, ms);
  }

  private async claim(): Promise<JobRow | null> {
    const lockSeconds = this.lockSeconds();
    const maxAttempts = this.opts.maxAttempts ?? 3;
    while (!this.stopped) {
      const claimed = await this.db.transaction(async (tx) => {
        // Lock both rows without waiting so recovery and changes from the host can commit
        // their recording and job state together. Clips wait for pending exports
        // and, when captions are requested, for pending transcription.
        const [row] = await tx.query<JobRow & { status: string; session_id: string; cancel_requested: boolean }>(
          `SELECT j.id, j.type, j.recording_id, j.attempts, j.status, j.cancel_requested, r.session_id
           FROM jobs j JOIN recordings r ON r.id = j.recording_id
           WHERE ((j.status = 'queued' AND j.run_after <= now()) OR (j.status = 'running' AND j.locked_until < now()))
             AND (j.type <> 'clip_recording' OR NOT EXISTS (
               SELECT 1 FROM jobs pending WHERE pending.recording_id = r.id AND pending.status IN ('queued', 'running')
                 AND (pending.type = 'process_recording' OR (pending.type = 'transcribe_recording' AND EXISTS (
                   SELECT 1 FROM clips c WHERE c.recording_id = r.id AND c.status = 'queued' AND c.captions
                 )))
             ))
           ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED FOR NO KEY UPDATE OF r SKIP LOCKED`,
        );
        if (!row) return null;
        const { status, session_id, cancel_requested, ...job } = row;
        // Storage failures can outlast the normal attempt budget. Keep unfinished cleanup claimable.
        if (status === "running" && job.attempts >= maxAttempts && job.type !== "purge_recording" && job.type !== "purge_raw") {
          await this.failExpiredJob(tx, job, cancel_requested);
          return { expiredSessionId: session_id };
        }
        const [claim] = await tx.query<{ claimed_at: string; locked_until: string }>(
          `UPDATE jobs SET status = 'running', attempts = attempts + 1,
                  run_after = now(), locked_until = now() + make_interval(secs => $2) WHERE id = $1
           RETURNING run_after::text AS claimed_at, locked_until::text AS locked_until`,
          [job.id, lockSeconds],
        );
        return { job: { ...job, attempts: job.attempts + 1, claimedAt: claim!.claimed_at, locked_until: claim!.locked_until } };
      });
      if (!claimed) return null;
      if (claimed.job) return claimed.job;
      this.opts.onChange?.(claimed.expiredSessionId);
    }
    return null;
  }

  private async failExpiredJob(tx: Queryable, job: JobRow, cancelled: boolean) {
    await tx.query(
      "UPDATE jobs SET status = 'failed', finished_at = now(), locked_until = NULL, error = $2 WHERE id = $1",
      [job.id, cancelled ? "cancelled" : "Worker lock expired after reaching the attempt limit."],
    );
    if (job.type === "process_recording") {
      await tx.query(
        `UPDATE recordings SET processing = 'failed', progress = NULL, processing_error = $2,
                rerun_requested = rerun_requested AND NOT $3 WHERE id = $1`,
        [job.recording_id, cancelled ? PROCESSING_STOPPED_TEXT : "Processing failed because the worker stopped. Try again, or check the server logs.", cancelled],
      );
      if (!cancelled) await this.rerunIfRequested(job.recording_id, tx);
    } else if (job.type === "transcribe_recording") {
      await tx.query("UPDATE recordings SET transcript = 'failed', progress = NULL WHERE id = $1", [job.recording_id]);
    } else if (job.type === "notes_recording") {
      await tx.query("UPDATE recordings SET notes = 'failed', notes_error = $2 WHERE id = $1", [job.recording_id, NOTES_ERROR_TEXT.failed]);
    } else if (job.type === "clip_recording") {
      await tx.query("UPDATE clips SET status = 'failed' WHERE recording_id = $1 AND status = 'queued'", [job.recording_id]);
    }
  }

  private async process(job: JobRow) {
    if (job.type === "purge_recording") return this.purge(job);
    if (job.type === "purge_raw") return this.purgeRaw(job);
    if (job.type === "notes_recording") return this.writeNotes(job);
    if (job.type === "clip_recording") return this.cutClips(job);
    const [rec] = await this.db.query<RecordingRow>(
      `SELECT r.id, r.session_id, r.started_at, r.stopped_at, st.settings
       FROM recordings r JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id
       WHERE r.id = $1 AND r.deleted_at IS NULL`,
      [job.recording_id],
    );
    if (!rec) {
      await this.db.query("UPDATE jobs SET status = 'done', finished_at = now() WHERE id = $1", [job.id]);
      return;
    }
    if (job.type === "transcribe_recording") {
      await this.db.query("UPDATE recordings SET transcript = 'processing', progress = NULL WHERE id = $1", [rec.id]);
      this.opts.onChange?.(rec.session_id);
    }

    // The host can stop it (cancel_requested on the job): looked for every few seconds, and at
    // once, for a job that was stopped while it waited to be picked up again.
    const stop = new AbortController();
    if (this.abort?.signal.aborted) stop.abort();
    else this.abort?.signal.addEventListener("abort", () => stop.abort(), { once: true });
    const lookForStop = () =>
      this.db
        .query<{ cancel_requested: boolean }>("SELECT cancel_requested FROM jobs WHERE id = $1", [job.id])
        .then(([row]) => {
          if (row?.cancel_requested) stop.abort();
        })
        .catch((err) => console.error(`[worker] could not check ${job.id} for a stop`, err));
    await lookForStop();
    const watch = setInterval(() => void lookForStop(), CANCEL_CHECK_MS);
    let work: string | undefined;
    const started = Date.now();
    try {
      const render = job.type === "process_recording" ? await this.startProcessing(rec.id, job) : null;
      if (job.type === "process_recording") {
        if (!render) return;
        this.opts.onChange?.(rec.session_id);
      }
      const dir = await makeTemporaryDirectory("job");
      work = dir;
      await withCancel(stop.signal, async () => {
        if (stop.signal.aborted) throw new CancelledError();
        if (render) await this.processRecording(rec, dir, job, render);
        else await this.transcribeRecording(rec, dir, job);
      });
      console.log(`[worker] ${job.type} ${job.id} for ${rec.id} done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    } catch (err) {
      if (err instanceof ProcessingClaimLost) {
        console.log(`[worker] skipped publication for stale processing attempt ${job.attempts} of ${job.id}`);
        return;
      }
      if (this.shuttingDown) return;
      if (stop.signal.aborted) {
        // Stopped on purpose: no retry, and nothing is wrong with the recording.
        console.log(`[worker] ${job.type} ${job.id} for ${rec.id} stopped by the host after ${((Date.now() - started) / 1000).toFixed(1)} s`);
        await this.db.transaction(async (tx) => {
          await tx.query("SELECT id FROM recordings WHERE id = $1 FOR NO KEY UPDATE", [rec.id]);
          const [owned] = await tx.query("UPDATE jobs SET status = 'failed', finished_at = now(), locked_until = NULL, error = 'cancelled' WHERE id = $1 AND status = 'running' AND attempts = $2 RETURNING id", [job.id, job.attempts]);
          if (!owned) return;
          if (job.type === "process_recording") {
            await tx.query("UPDATE recordings SET processing = 'failed', progress = NULL, processing_error = $2, rerun_requested = false WHERE id = $1", [rec.id, PROCESSING_STOPPED_TEXT]);
          } else {
            await tx.query("UPDATE recordings SET transcript = 'failed', progress = NULL WHERE id = $1", [rec.id]);
          }
        });
        return;
      }
      // Logs and the database get the reason only, never media.
      const reason = err instanceof FfmpegError ? `${err.message}: ${err.stderrTail.split("\n").slice(-3).join(" ")}` : String(err);
      console.error(`[worker] ${job.type} ${job.id} attempt ${job.attempts} failed:`, reason);
      const finalAttempt = err instanceof InsufficientScratchSpace || job.attempts >= (this.opts.maxAttempts ?? 3);
      await this.db.transaction(async (tx) => {
        await tx.query("SELECT id FROM recordings WHERE id = $1 FOR NO KEY UPDATE", [rec.id]);
        const [updated] = await tx.query(
          finalAttempt
            ? "UPDATE jobs SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1 AND status = 'running' AND attempts = $3 RETURNING id"
            : "UPDATE jobs SET status = 'queued', run_after = now() + make_interval(secs => $4), error = $2 WHERE id = $1 AND status = 'running' AND attempts = $3 RETURNING id",
          finalAttempt ? [job.id, reason.slice(0, 2000), job.attempts] : [job.id, reason.slice(0, 2000), job.attempts, 30 * job.attempts],
        );
        if (!updated) return;
        if (job.type === "process_recording") {
          await tx.query(
            `UPDATE recordings SET
               processing = CASE WHEN $4 AND revision > 0 THEN 'ready' ELSE $2 END,
               progress = NULL,
               processing_error = CASE WHEN $4 AND revision > 0 THEN 'Previous files remain available but may not include the latest changes. ' || $3 ELSE $3 END
             WHERE id = $1`,
            [rec.id, finalAttempt ? "failed" : "queued", finalAttempt ? (err instanceof InsufficientScratchSpace ? err.message : "Processing failed. Try again, or check the server logs.") : null, err instanceof InsufficientScratchSpace],
          );
          // A queued retention job from the previous revision must not survive a rollback
          // and delete newer uploads that this refused attempt never published.
          if (err instanceof InsufficientScratchSpace) {
            await tx.query(
              `UPDATE jobs SET status = 'done', finished_at = now(), error = 'kept: re-render refused'
               WHERE recording_id = $1 AND type = 'purge_raw' AND status = 'queued'
                 AND EXISTS (SELECT 1 FROM recordings WHERE id = $1 AND revision > 0)`,
              [rec.id],
            );
          }
          // A track that finished during this run may be what it needed.
          if (finalAttempt && !(err instanceof InsufficientScratchSpace)) await this.rerunIfRequested(rec.id, tx);
        } else {
          await tx.query("UPDATE recordings SET transcript = $2, progress = NULL WHERE id = $1", [rec.id, finalAttempt ? "failed" : "queued"]);
        }
      });
    } finally {
      clearInterval(watch);
      await this.db.query("UPDATE recordings SET progress = NULL WHERE id = $1 AND EXISTS (SELECT 1 FROM jobs WHERE id = $2 AND status = 'running' AND attempts = $3)", [rec.id, job.id, job.attempts]).catch(() => {});
      if (work) await rm(work, { recursive: true, force: true });
      this.opts.onChange?.(rec.session_id);
    }
  }

  private async withLease<T>(job: JobRow, fn: () => Promise<T>): Promise<T> {
    // Finish an in-flight renewal before taking DB locks, and keep the lease
    // unchanged until the ownership check and its updates have committed.
    job.checkingLease = true;
    try {
      await job.renewing;
      return await fn();
    } finally {
      job.checkingLease = false;
    }
  }

  private async startProcessing(recordingId: string, job: JobRow) {
    return this.withLease(job, () => this.db.transaction(async (tx) => {
      // Snapshot render inputs while excluding chunk commits and track completions.
      // The timestamp also fences publication and lets retention detect later commits.
      await tx.query("SELECT id FROM recordings WHERE id = $1 FOR NO KEY UPDATE", [recordingId]);
      const [owned] = await tx.query("SELECT id FROM jobs WHERE id = $1 AND status = 'running' AND attempts = $2 AND locked_until = $3::timestamptz FOR UPDATE", [job.id, job.attempts, job.locked_until]);
      if (!owned) return null;
      const [row] = await tx.query<{
        started_at: string; media_version: number; apply_filters: boolean; queued_export_recipe: QueuedExportRecipe | null;
      }>(
        `UPDATE recordings SET processing = 'processing', processing_started_at = clock_timestamp(), progress = NULL,
                               rerun_requested = false, scheduled_media_version = media_version
         WHERE id = $1 AND deleted_at IS NULL AND raw_deleted_at IS NULL RETURNING processing_started_at::text AS started_at, media_version, apply_filters, queued_export_recipe`,
        [recordingId],
      );
      if (!row) {
        await tx.query("UPDATE jobs SET status = 'failed', finished_at = now(), locked_until = NULL, error = 'originals removed' WHERE id = $1 AND status = 'running' AND attempts = $2", [job.id, job.attempts]);
        await tx.query("UPDATE recordings SET processing = CASE WHEN revision > 0 THEN 'ready' ELSE 'failed' END, progress = NULL, processing_error = 'The original uploads were removed and cannot be processed again.' WHERE id = $1 AND deleted_at IS NULL AND raw_deleted_at IS NOT NULL AND processing IN ('queued', 'processing')", [recordingId]);
        return null;
      }
      const queuedRecipe = this.opts.deferredGuestVideo && row.queued_export_recipe?.settings.exportSelection?.mode === "combined-first"
        ? row.queued_export_recipe
        : null;
      const applyFilters = queuedRecipe?.applyFilters ?? row.apply_filters;
      return {
        ...row, apply_filters: applyFilters, queued_export_recipe: queuedRecipe,
        ...await this.readRenderInputs(tx, recordingId, undefined, applyFilters),
      };
    }));
  }

  /**
   * Remove a deleted recording's files: its chunks (by track prefix, so objects that were
   * uploaded but never committed go too) and its outputs. A guest's PUT signed just before
   * the delete can still land afterwards, so the job comes back once more after those URLs
   * have expired, and only then is done.
   */
  private async purge(job: JobRow) {
    try {
      const [rec] = await this.db.query<{ session_id: string; due: boolean }>(
        `SELECT r.session_id, now() < j.created_at + make_interval(secs => $2) AS due
         FROM recordings r JOIN jobs j ON j.id = $3 WHERE r.id = $1`,
        [job.recording_id, this.purgeRepeatMs() / 1000, job.id],
      );
      if (rec) {
        const tracks = await this.db.query<{ id: string }>("SELECT id FROM tracks WHERE recording_id = $1", [job.recording_id]);
        let removed = await this.storage.deletePrefix(`outputs/${rec.session_id}/${job.recording_id}/`);
        for (const t of tracks) removed += await this.storage.deletePrefix(`recordings/${rec.session_id}/${t.id}/`);
        console.log(`[worker] purged ${removed} object(s) of deleted recording ${job.recording_id}`);
      }
      if (rec?.due) {
        await this.db.query(
          `UPDATE jobs SET status = 'queued', attempts = 0, locked_until = NULL,
                  run_after = created_at + make_interval(secs => $2) WHERE id = $1`,
          [job.id, this.purgeRepeatMs() / 1000],
        );
      } else {
        await this.db.query("UPDATE jobs SET status = 'done', finished_at = now(), error = NULL WHERE id = $1", [job.id]);
      }
    } catch (err) {
      console.error(`[worker] purge ${job.id} attempt ${job.attempts} failed:`, String(err));
      // Keeps trying (storage may be down for a while); never leave files of a deleted recording behind.
      await this.db.query(
        "UPDATE jobs SET status = 'queued', run_after = now() + make_interval(secs => $3), error = $2 WHERE id = $1",
        [job.id, String(err).slice(0, 2000), Math.min(3600, 30 * job.attempts)],
      );
    }
  }

  private async claimDeferredGuestVideo() {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query<DeferredGuestVideoJob & { obsolete: boolean; already_published: boolean }>(
        `SELECT w.expected_revision, w.guest_id, w.recipe, w.state, w.attempts, w.staged_key,
                r.id, r.session_id, r.started_at, r.stopped_at,
                (r.revision <> w.expected_revision OR r.deleted_at IS NOT NULL OR r.raw_deleted_at IS NOT NULL
                  OR r.media_version <> r.published_media_version) AS obsolete,
                EXISTS (SELECT 1 FROM outputs o WHERE o.recording_id = r.id AND o.participant_id = w.guest_id
                        AND o.kind = 'video') AS already_published
         FROM deferred_guest_video_work w JOIN recordings r ON r.id = w.recording_id
         WHERE (w.state = 'running' AND coalesce(w.locked_until, '-infinity') <= clock_timestamp())
            OR (w.state = 'queued' AND w.run_after <= now())
            OR (w.state IN ('stale', 'failed', 'done', 'cancelled') AND w.staged_key IS NOT NULL AND w.run_after <= now()
                AND coalesce(w.locked_until, '-infinity') <= clock_timestamp())
         ORDER BY w.run_after LIMIT 1 FOR UPDATE OF r, w SKIP LOCKED`,
      );
      if (!row) return null;
      const key = [row.id, row.expected_revision, row.guest_id];
      if (row.staged_key) await this.retireDeferredStage(tx, row, row.staged_key);
      if (row.state !== "queued" && row.state !== "running") return { job: row };

      const terminal = row.obsolete ? "stale" : row.already_published ? "done" :
        row.attempts >= (this.opts.maxAttempts ?? 3) ? "failed" : null;
      if (terminal) {
        await tx.query(`UPDATE deferred_guest_video_work SET state = $4, locked_until = NULL WHERE ${DEFERRED_WORK_KEY}`, [...key, terminal]);
        return { job: row };
      }
      const [lease] = await tx.query<{ claimed_at: string }>(
        `UPDATE deferred_guest_video_work SET state = 'running', attempts = attempts + 1,
           claimed_at = clock_timestamp(), locked_until = clock_timestamp() + make_interval(secs => $4)
         WHERE ${DEFERRED_WORK_KEY} RETURNING claimed_at::text AS claimed_at`,
        [...key, this.lockSeconds()],
      );
      const source = await this.readRenderInputs(tx, row.id, { id: row.guest_id, applyFilters: row.recipe.applyFilters });
      return { job: { ...row, attempts: row.attempts + 1, claimed_at: lease!.claimed_at }, source };
    });
  }

  private async processDeferredGuestVideo(): Promise<boolean> {
    const claimed = await this.claimDeferredGuestVideo();
    if (!claimed) return false;
    const { job, source } = claimed;
    if (!source) return true;
    this.deferredCurrent = job;
    const key = [job.id, job.expected_revision, job.guest_id, job.attempts, job.claimed_at];

    const abort = this.abort;
    let renewing = false;
    const renew = setInterval(() => {
      if (renewing) return;
      renewing = true;
      void this.db.query(
        `UPDATE deferred_guest_video_work SET locked_until = clock_timestamp() + make_interval(secs => $6)
         WHERE ${DEFERRED_WORK_CLAIM} RETURNING guest_id`,
        [...key, this.lockSeconds()],
      ).then(([owned]) => {
        if (!owned) abort?.abort();
      }).catch((err) => console.error("[worker] deferred video lease renewal failed:", String(err)))
        .finally(() => { renewing = false; });
    }, Math.min(60_000, this.lockSeconds() * 1000 / 3));
    let dir: string | undefined;
    let staged: string | undefined;
    let uploadCompleted = false;
    let publicationBodyDone = false;
    let interrupted = false;
    try {
      throwIfCancelled();
      parseExportSelection(job.recipe.selection);
      dir = await withTemporaryJob({
        jobId: `deferred:${job.id}:${job.expected_revision}:${job.guest_id}`,
        attempts: job.attempts, claimedAt: job.claimed_at, instance: scratchInstance(this.opts.databaseUrl) ?? "",
      }, () => makeTemporaryDirectory("job"));
      const { inputs, lastEnd } = await this.collectRenderInputs(job, dir, source, false);
      let skippedVideo = false;
      const files = await renderRecording(inputs, {
        ffmpeg: this.opts.ffmpeg,
        ffprobe: this.opts.ffprobe,
        videoEncoder: this.opts.videoEncoder,
        workDir: join(dir, "out"),
        durationMs: Math.max(1000, (job.stopped_at ?? lastEnd) - job.started_at),
        videoQuality: job.recipe.videoQuality,
        frameRate: job.recipe.frameRate,
        loudness: job.recipe.levelLoudness ? PODCAST_LOUDNESS : null,
        guestVideoOnly: true,
        onSkipped: (track) => { if (track.kind === "video") skippedVideo = true; },
      });
      const [file] = files;
      if (skippedVideo || files.length !== 1 || !file || file.kind !== "video" ||
          file.participantId !== job.guest_id || file.contentType !== "video/mp4" ||
          !file.durationMs || !Number.isFinite(file.durationMs) || file.durationMs < 0 ||
          !source.tracks.some((track) => track.id === file.trackId && track.kind === "video")) {
        throw new Error("Missing or invalid deferred guest video");
      }
      const bytes = (await stat(file.path)).size;
      if (bytes <= 0 || !(await probeStreams(this.opts.ffprobe, file.path, "mov,mp4,m4a,3gp,3g2,mj2")).includes("video")) {
        throw new Error("Deferred guest output has no video");
      }
      const id = newId("out");
      const object = `outputs/${job.session_id}/${job.id}/${id}.mp4`;
      const [owned] = await this.db.query(
        `UPDATE deferred_guest_video_work SET staged_key = $6
         WHERE ${DEFERRED_WORK_CLAIM} RETURNING guest_id`,
        [...key, object],
      );
      if (!owned) return true;

      staged = object;
      const stored = await this.storage.uploadFrom(object, file.path, file.contentType, currentCancelSignal());
      uploadCompleted = true;
      if (stored !== bytes || !await this.verifyPublishedExports([{ storage_key: object, bytes }])) {
        throw new Error("Staged guest video is missing or incomplete");
      }
      throwIfCancelled();
      const committed = await this.publishDeferredGuestVideo(job.id, job.expected_revision, job.guest_id, async (tx) => {
        throwIfCancelled();
        const rows = await tx.query<{ file_name: string }>("SELECT file_name FROM outputs WHERE recording_id = $1", [job.id]);
        const names = new Set(rows.map((row) => row.file_name.toLowerCase()));
        const base = file.fileName.replace(/ - video\.mp4$/i, "");
        let fileName = file.fileName;
        for (let suffix = 2; names.has(fileName.toLowerCase()); suffix++) fileName = `${base} (${suffix}) - video.mp4`;
        await insertOutput(tx, job.id, { ...file, id, fileName, key: object, bytes });
      }, job.attempts, job.claimed_at, () => { publicationBodyDone = true; });
      if (committed) {
        staged = undefined;
        this.opts.onChange?.(job.session_id);
      }
    } catch (err) {
      interrupted = this.shuttingDown && abort?.signal.aborted === true;
      if (!interrupted) {
        const state = job.attempts < (this.opts.maxAttempts ?? 3) ? "queued" : "failed";
        console.error(`[worker] deferred guest video attempt ${job.attempts} failed:`, err instanceof Error ? err.name : "unknown");
        await this.db.query(
          `UPDATE deferred_guest_video_work SET state = $6, locked_until = NULL,
             run_after = now() + make_interval(secs => $7) WHERE ${DEFERRED_WORK_CLAIM}`,
          [...key, state, 30 * job.attempts],
        );
      }
    } finally {
      clearInterval(renew);
      try {
        try {
          if (staged && publicationBodyDone) {
            console.error("[worker] deferred publication outcome ambiguous; retained output key:", staged);
            await this.db.transaction(async (tx) => {
              await this.retireDeferredStage(tx, job, staged!);
              await tx.query("UPDATE deferred_guest_video_cleanup SET run_after = GREATEST(run_after, now() + make_interval(secs => $2)) WHERE storage_key = $1", [staged, this.lockSeconds()]);
            });
          } else if (staged && uploadCompleted) await this.cleanupDeferredStage(job, staged);
          else if (staged) await this.db.transaction((tx) => this.retireDeferredStage(tx, job, staged!));
        } finally {
          if (dir) await rm(dir, { recursive: true, force: true });
        }
      } finally {
        if (interrupted) await this.releaseDeferredAttempt(job, true);
        await this.db.query(
          `UPDATE deferred_guest_video_work SET locked_until = NULL
           WHERE ${DEFERRED_WORK_KEY} AND state = 'cancelled' AND attempts = $4 AND claimed_at = $5::timestamptz`,
          key,
        );
      }
    }
    return true;
  }

  private async releaseDeferredAttempt(job: DeferredGuestVideoClaim, requeue: boolean) {
    // A timed-out stop refunds the attempt but retains its lease. The claim timestamp
    // fences delayed writes even if the next worker receives the same attempt number.
    await this.db.query(
      `UPDATE deferred_guest_video_work SET attempts = attempts - 1,
         state = CASE WHEN $6 THEN 'queued' ELSE state END,
         locked_until = CASE WHEN $6 THEN NULL ELSE locked_until END,
         run_after = CASE WHEN $6 THEN now() ELSE run_after END
       WHERE ${DEFERRED_WORK_OWNER}`,
      [job.id, job.expected_revision, job.guest_id, job.attempts, job.claimed_at, requeue],
    );
  }

  private async retireDeferredStage(
    tx: Queryable, job: Pick<DeferredGuestVideoJob, "id" | "expected_revision" | "guest_id">, key: string,
  ) {
    // Match the claim and publication lock order, including when the
    // failed-upload owner calls this with no locks held.
    const [recording] = await tx.query("SELECT id FROM recordings WHERE id = $1 FOR UPDATE", [job.id]);
    if (!recording) return;
    await tx.query(
      `UPDATE deferred_guest_video_work SET staged_key = NULL WHERE ${DEFERRED_WORK_KEY} AND staged_key = $4`,
      [job.id, job.expected_revision, job.guest_id, key],
    );
    await tx.query(
      "INSERT INTO deferred_guest_video_cleanup (storage_key, recording_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [key, job.id],
    );
  }

  private async sweepDeferredStages() {
    const stages = await this.db.transaction(async (tx) => {
      // Cleanup remains available with deferred rendering disabled.
      const retired = await tx.query<Pick<DeferredGuestVideoJob, "id" | "expected_revision" | "guest_id"> & { staged_key: string }>(
        `SELECT w.recording_id AS id, w.expected_revision, w.guest_id, w.staged_key
         FROM recordings r JOIN deferred_guest_video_work w ON w.recording_id = r.id
         WHERE w.state IN ('stale', 'failed', 'done', 'cancelled') AND w.staged_key IS NOT NULL
           AND coalesce(w.locked_until, '-infinity') <= clock_timestamp()
         ORDER BY w.run_after LIMIT 50 FOR UPDATE OF r, w SKIP LOCKED`,
      );
      for (const job of retired) await this.retireDeferredStage(tx, job, job.staged_key);
      return tx.query<{ storage_key: string; recording_id: string; expired: boolean }>(
        `UPDATE deferred_guest_video_cleanup SET run_after = now() + interval '1 hour'
         WHERE storage_key IN (
           SELECT c.storage_key FROM deferred_guest_video_cleanup c WHERE c.run_after <= now()
           AND NOT EXISTS (
             SELECT 1 FROM zip_download_leases z WHERE z.storage_key = c.storage_key AND z.expires_at > now()
           )
           ORDER BY run_after LIMIT 50 FOR UPDATE SKIP LOCKED
         ) RETURNING storage_key, recording_id, retired_at + interval '24 hours' <= now() AS expired`,
      );
    });
    if (stages.length === 0) return;
    // Share one verification deadline across the batch so a slow store cannot
    // use the full budget again for every pending key.
    const signal = AbortSignal.timeout(Math.min(PURGE_VERIFY_TIMEOUT_MS, this.lockSeconds() * 500));
    const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    for (const { storage_key: key, recording_id: recordingId, expired } of stages) {
      if (signal.aborted) break;
      try {
        const [refs] = await this.db.query<{ published: boolean; leased: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM outputs WHERE recording_id = $1 AND storage_key = $2) AS published,
                  EXISTS (SELECT 1 FROM zip_download_leases WHERE storage_key = $2 AND expires_at > now()) AS leased`,
          [recordingId, key],
        );
        const { published, leased } = refs!;
        if (!published && leased) continue;
        if (!published) {
          signal.throwIfAborted();
          const object = await Promise.race([this.storage.head(key, signal), aborted]);
          signal.throwIfAborted();
          if (object) {
            await Promise.race([this.storage.delete([key], signal), aborted]);
            signal.throwIfAborted();
          } else if (!expired) {
            // A late upload can still arrive. Use the same 24-hour grace as
            // abandoned scratch, and expire only a confirmed absence.
            continue;
          }
        }
        await this.db.query("DELETE FROM deferred_guest_video_cleanup WHERE storage_key = $1", [key]);
      } catch (err) {
        console.error("[worker] could not sweep deferred guest stage:", String(err));
      }
    }
  }

  private async cleanupDeferredStage(job: DeferredGuestVideoJob, key: string): Promise<boolean> {
    // A database commit may succeed even when its caller sees a connection error.
    // Only a key still absent from the published manifest can be discarded.
    const params = [job.id, job.expected_revision, job.guest_id, key];
    try {
      const [published] = await this.db.query("SELECT 1 FROM outputs WHERE recording_id = $1 AND storage_key = $2", [job.id, key]);
      if (!published) await this.storage.delete([key]);
      await this.db.query(
        `UPDATE deferred_guest_video_work SET staged_key = NULL WHERE ${DEFERRED_WORK_KEY} AND staged_key = $4`,
        params,
      );
      await this.db.query("DELETE FROM deferred_guest_video_cleanup WHERE storage_key = $1", [key]);
      return true;
    } catch (err) {
      console.error("[worker] could not remove staged guest video:", String(err));
      await this.db.query(
        `UPDATE deferred_guest_video_work SET run_after = GREATEST(run_after, now() + interval '1 minute')
         WHERE ${DEFERRED_WORK_KEY} AND staged_key = $4`,
        params,
      );
      return false;
    }
  }

  /** Commit metadata for an already validated guest video under the publication lock. */
  async publishDeferredGuestVideo(
    recordingId: string, expectedRevision: number, guestId: string, publish: (tx: Queryable) => Promise<void>, attempt: number, claimedAt: string | null = null, onBodyDone?: () => void,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [recording] = await tx.query<{ revision: number; unavailable: boolean }>(
        `SELECT revision, (deleted_at IS NOT NULL OR raw_deleted_at IS NOT NULL OR media_version <> published_media_version) AS unavailable
         FROM recordings WHERE id = $1 FOR UPDATE`, [recordingId],
      );
      if (!recording) return false;
      const key = [recordingId, expectedRevision, guestId];
      if (recording.revision !== expectedRevision || recording.unavailable) {
        await tx.query(
          `UPDATE deferred_guest_video_work SET state = 'stale'
           WHERE ${DEFERRED_WORK_KEY} AND state IN ('queued', 'running', 'failed')`,
          key,
        );
        return false;
      }
      const [finished] = await tx.query(
        `UPDATE deferred_guest_video_work SET state = 'done', locked_until = NULL, staged_key = NULL
         WHERE ${DEFERRED_WORK_CLAIM} RETURNING guest_id`,
        [...key, attempt, claimedAt],
      );
      if (!finished) return false;
      await publish(tx);
      onBodyDone?.();
      return true;
    });
  }

  /**
   * RAW_RETENTION_DAYS after a recording is processed: delete its original uploads, keep the
   * processed files. Only after verifying the published exports, with no open tracks or work
   * queued. A later successful processing run schedules retention again.
   */
  private async purgeRaw(job: JobRow) {
    const claim = () => [job.id, job.attempts, job.locked_until];
    const ownsJob = "id = $1 AND status = 'running' AND attempts = $2 AND locked_until = $3::timestamptz";
    const done = (db: Queryable, error: string | null = null) =>
      db.query(`UPDATE jobs SET status = 'done', finished_at = now(), error = $4 WHERE ${ownsJob}`, [...claim(), error]);
    type TrackEvidence = { id: string; participant_id: string; kind: string; status: string; recent: boolean; output_id: string | null; storage_key: string | null; bytes: number | null };
    const requeue = (tx: Queryable) =>
      tx.query(`UPDATE jobs SET status = 'queued', attempts = 0, locked_until = NULL, run_after = now() + interval '1 hour' WHERE ${ownsJob}`, claim());
    const readPublication = async (tx: Queryable, before?: { started: string; tracks: TrackEvidence[] }) => {
      // Serialize with publication and enqueue, and fence the deletion marker against a new claim.
      await tx.query("SELECT id FROM recordings WHERE id = $1 FOR UPDATE", [job.recording_id]);
      const [owned] = await tx.query(`SELECT id FROM jobs WHERE ${ownsJob} AND locked_until > clock_timestamp() FOR UPDATE`, claim());
      if (!owned) return;
      const [row] = await tx.query<{ session_id: string; processing: string; processing_error: string | null; media_version: number; published_media_version: number; revision: number; processed_at: string | null; started: string | null; deleted_at: Date | null; raw_deleted_at: Date | null; skipped_tracks: unknown[]; published_guest_video_recipe: PublishedGuestVideoRecipe | null; busy: boolean }>(
        `SELECT r.session_id, r.processing, r.processing_error, r.media_version, r.published_media_version, r.revision, r.processed_at::text AS processed_at, r.deleted_at, r.raw_deleted_at, r.skipped_tracks,
                r.processing_started_at::text AS started, r.published_guest_video_recipe,
                (EXISTS (SELECT 1 FROM jobs j WHERE j.recording_id = r.id AND j.type = 'process_recording' AND j.status IN ('queued', 'running'))
                 OR EXISTS (
                   SELECT 1 FROM deferred_guest_video_work w WHERE w.recording_id = r.id
                     AND (($2::boolean AND w.state IN ('queued', 'running'))
                       OR (w.state IN ('running', 'cancelled') AND w.locked_until > clock_timestamp()))
                 )) AS busy
         FROM recordings r WHERE r.id = $1`,
        [job.recording_id, this.opts.deferredGuestVideo ?? false],
      );
      if (!row || row.deleted_at) return void (await done(tx));
      // The marker already authorizes deletion. A previous claim may have stopped
      // after setting it, so resume the idempotent cleanup on the next claim.
      if (row.raw_deleted_at) {
        if (before) return void (await requeue(tx));
        return { resumeSessionId: row.session_id };
      }
      if (row.busy || row.processing === "queued" || row.processing === "processing") return void (await requeue(tx));
      if (row.processing !== "ready" || row.revision === 0 || !row.processed_at || row.processing_error || row.media_version !== row.published_media_version) return void (await done(tx, "kept: not fully processed"));

      const tracks = await tx.query<TrackEvidence>(
        `SELECT t.id, t.participant_id, t.kind, t.status,
                EXISTS (SELECT 1 FROM chunks c WHERE c.track_id = t.id AND c.committed_at >= $2::timestamptz) AS recent,
                o.id AS output_id, o.storage_key, o.bytes
         FROM tracks t LEFT JOIN LATERAL (
           SELECT id, storage_key, bytes FROM outputs WHERE recording_id = t.recording_id AND track_id = t.id AND kind = t.kind
           ORDER BY id LIMIT 1
         ) o ON true WHERE t.recording_id = $1 AND t.kind <> 'mask' ORDER BY t.id`,
        [job.recording_id, row.started],
      );
      if (before && (row.started !== before.started || JSON.stringify(tracks) !== JSON.stringify(before.tracks))) {
        return void (await requeue(tx));
      }
      // A track the files lack exists only in its upload.
      if (row.skipped_tracks.length > 0) return void (await done(tx, "kept: some tracks couldn't be read"));
      const recipe = row.published_guest_video_recipe;
      const deferred = new Set(recipe?.selection?.mode === "combined-first" ? recipe.deferredGuestIds : []);
      if (!row.started || tracks.length === 0 || tracks.some((track) => {
        if (track.status === "recording" || track.recent) return true;
        if (!track.output_id && track.kind === "video" && deferred.has(track.participant_id)) return false;
        return !track.output_id || !track.storage_key || (track.bytes ?? 0) <= 0;
      })) {
        return void (await done(tx, "kept: track inclusion is not verified"));
      }

      const files = await tx.query<{ id: string; kind: string; contentType: string; storage_key: string; bytes: number }>(
        `SELECT id, kind, content_type AS "contentType", storage_key, bytes FROM outputs
         WHERE recording_id = $1 AND kind IN ('audio', 'video', 'screen', 'combined') ORDER BY id`,
        [job.recording_id],
      );
      if (!hasRequiredExports(files, deferred.size > 0)) return void (await done(tx, "kept: required exports were not published"));
      return { row, files, started: row.started, tracks };
    };
    try {
      const snapshot = await this.withLease(job, () => this.db.transaction(readPublication));
      if (!snapshot) return;
      let sessionId = snapshot.resumeSessionId;
      if (snapshot.row) {
        const { row, files } = snapshot;
        // Resolving the storage route can query the database, so the checks run outside both transactions.
        const verified = await this.verifyPublishedExports(files);
        sessionId = await this.withLease(job, () => this.db.transaction(async (tx) => {
          const current = await readPublication(tx, snapshot);
          if (!current?.row) return;
          const samePublication = current.row.revision === row.revision &&
            current.row.processed_at === row.processed_at && current.row.session_id === row.session_id &&
            current.files.length === files.length && current.files.every((file, i) => {
              const before = files[i]!;
              return file.id === before.id && file.storage_key === before.storage_key && file.bytes === before.bytes &&
                file.kind === before.kind && file.contentType === before.contentType;
            });
          if (!samePublication) return void (await done(tx, "kept: publication changed during verification"));
          if (!verified) return void (await done(tx, "kept: some published exports are missing or incomplete"));

          // Mark first, so uploads and re-processing are refused while the files go.
          await tx.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [job.recording_id]);
          // A flag-off worker can purge past unclaimed or expired work. The recording
          // lock prevents a new claim from acquiring that work before this commit.
          await tx.query(
            "UPDATE deferred_guest_video_work SET state = 'stale' WHERE recording_id = $1 AND state IN ('queued', 'running')",
            [job.recording_id],
          );
          return current.row.session_id;
        }));
      }
      if (!sessionId) return;
      const tracks = await this.db.query<{ id: string }>("SELECT id FROM tracks WHERE recording_id = $1", [job.recording_id]);
      let removed = 0;
      for (const t of tracks) removed += await this.storage.deletePrefix(`recordings/${sessionId}/${t.id}/`);
      await this.db.query("DELETE FROM chunks WHERE track_id IN (SELECT id FROM tracks WHERE recording_id = $1)", [job.recording_id]);
      await this.withLease(job, () => done(this.db));
      console.log(`[worker] removed ${removed} original upload object(s) of ${job.recording_id} (retention)`);
      this.opts.onChange?.(sessionId);
    } catch (err) {
      console.error(`[worker] purge_raw ${job.id} attempt ${job.attempts} failed:`, String(err));
      await this.withLease(job, () => this.db.query(
        `UPDATE jobs SET status = 'queued', run_after = now() + make_interval(secs => $5), error = $4 WHERE ${ownsJob}`,
        [...claim(), String(err).slice(0, 2000), Math.min(3600, 30 * job.attempts)],
      ));
    }
  }

  private async verifyPublishedExports(files: ReadonlyArray<{ storage_key: string; bytes: number }>) {
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(Math.min(PURGE_VERIFY_TIMEOUT_MS, this.lockSeconds() * 500));
    const signal = AbortSignal.any([controller.signal, deadline]);
    const aborted = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    try {
      const checks = Promise.all(files.map(async (file) =>
        file.bytes > 0 && (await this.storage.head(file.storage_key, signal))?.bytes === file.bytes,
      ));
      return (await Promise.race([checks, aborted])).every(Boolean);
    } finally {
      controller.abort();
    }
  }

  private purgeRepeatMs() {
    return this.opts.purgeRepeatMs ?? (UPLOAD_URL_TTL_S + 60) * 1000;
  }

  private async sweepProcessingOutputs() {
    await this.db.query(
      `DELETE FROM zip_download_leases WHERE (lease_id, storage_key) IN (
         SELECT lease_id, storage_key FROM zip_download_leases
         WHERE expires_at <= now() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
       )`,
    );
    // A live claim owns its stage keys until the publication transaction removes them.
    // Queued retries keep their staged keys until the retry's backoff has elapsed.
    const batch = await this.db.query<{ storage_key: string; forget: boolean }>(
      `UPDATE processing_output_cleanup
       SET retired_at = coalesce(retired_at, now()), run_after = now() + interval '10 minutes'
       WHERE storage_key IN (
         SELECT c.storage_key FROM processing_output_cleanup c
         WHERE c.run_after <= now() AND NOT EXISTS (
           SELECT 1 FROM jobs j WHERE j.id = c.job_id
             AND ((j.status = 'running' AND j.run_after = c.claimed_at)
                  OR (j.status = 'queued' AND j.run_after > now()))
         )
         AND NOT EXISTS (
           SELECT 1 FROM zip_download_leases z WHERE z.storage_key = c.storage_key AND z.expires_at > now()
         )
         ORDER BY c.run_after, c.storage_key LIMIT 50 FOR UPDATE OF c SKIP LOCKED
       )
       RETURNING storage_key, (job_id IS NULL OR retired_at <= now() - interval '24 hours') AS forget`,
    );
    if (!batch.length) return;
    const signal = AbortSignal.timeout(PURGE_VERIFY_TIMEOUT_MS);
    const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    for (const { storage_key: key, forget } of batch) {
      if (signal.aborted) break;
      try {
        // Storage keys identify objects globally. The cleanup row's recording
        // is provenance, and any published reference protects the object.
        const [refs] = await this.db.query<{ published: boolean; leased: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM outputs WHERE storage_key = $1) AS published,
                  EXISTS (SELECT 1 FROM zip_download_leases WHERE storage_key = $1 AND expires_at > now()) AS leased`,
          [key],
        );
        const { published, leased } = refs!;
        if (!published && leased) continue;
        if (!published) {
          signal.throwIfAborted();
          await Promise.race([this.storage.delete([key], signal), aborted]);
          signal.throwIfAborted();
        }
        // A disconnected worker's upload can finish after the first delete.
        // Keep retrying stage keys for a day. Superseded keys have no writer.
        if (published || forget) {
          await this.db.query("DELETE FROM processing_output_cleanup WHERE storage_key = $1", [key]);
        }
      } catch (err) {
        console.error("[worker] could not sweep processing output:", String(err));
      }
    }
  }

  private lockSeconds() {
    return Math.max(1, Math.round((this.opts.lockMs ?? 10 * 60 * 1000) / 1000));
  }

  private async processRecording(rec: RecordingRow, work: string, job: JobRow, render: NonNullable<Awaited<ReturnType<JobRunner["startProcessing"]>>>) {
    const { outputs, skipped, filtersFailed, settings, selection, deferredGuestIds } = await this.render(rec, work, job, render);
    const discardUnpublished = async () => {
      if (!outputs.length) return;
      await this.storage.delete(outputs.map((o) => o.key))
        .catch((err) => console.error("[worker] could not remove unpublished files:", String(err)));
    };
    try { throwIfCancelled(); } catch (err) { await discardUnpublished(); throw err; }
    const recipe: DeferredGuestVideoWork["recipe"] = {
      selection,
      ...(selection.mode === "combined-first" && { deferredGuestIds }),
      videoQuality: settings.videoQuality,
      frameRate: settings.frameRate,
      levelLoudness: settings.levelLoudness,
      applyFilters: render.apply_filters,
    };
    let bodyDone = false;
    const rerun = await this.db.transaction(async (tx) => {
      // Locked first, so a track finishing right now either asks for a rerun before we read it or finds the job done.
      const [row] = await tx.query<{ rerun_requested: boolean; published_media_version: number }>(
        `SELECT rerun_requested, published_media_version FROM recordings WHERE id = $1 AND processing_started_at = $2::timestamptz
         AND deleted_at IS NULL AND raw_deleted_at IS NULL FOR UPDATE`,
        [rec.id, render.started_at],
      );
      throwIfCancelled();
      if (!row) throw new ProcessingClaimLost();
      const [finished] = await tx.query(
        `UPDATE jobs SET status = 'done', finished_at = now(), error = NULL
         WHERE id = $1 AND status = 'running' AND attempts = $2 AND run_after = $3::timestamptz RETURNING id`,
        [job.id, job.attempts, job.claimedAt],
      );
      if (!finished) throw new ProcessingClaimLost();
      const rerun = row.rerun_requested;
      // Clips remain valid across explicit reprocessing of the same media.
      const mediaChanged = row.published_media_version !== render.media_version;
      if (mediaChanged) {
        // Retire the old batch before making its clip IDs queued again. A worker
        // that already read the old source must lose its claim to these rows.
        await tx.query(
          `UPDATE jobs SET status = 'done', finished_at = now(), locked_until = NULL
           WHERE recording_id = $1 AND type = 'clip_recording' AND status IN ('queued', 'running')`,
          [rec.id],
        );
        const durationMs = outputs.find((o) => o.kind === "combined")?.durationMs ??
          (rec.stopped_at === null ? null : Math.max(1000, rec.stopped_at - rec.started_at));
        // Keep the requested bounds, including those outside the new export.
        const clips = await tx.query<{ status: string }>(
          `UPDATE clips SET output_id = NULL, status = CASE WHEN end_ms > $2 THEN 'failed' ELSE 'queued' END
           WHERE recording_id = $1 RETURNING status`,
          [rec.id, durationMs],
        );
        if (clips.some((clip) => clip.status === "queued")) await queueClips(tx, rec.id);
      }
      const old = await tx.query<{ storage_key: string }>(
        "DELETE FROM outputs WHERE recording_id = $1 AND ($2 OR kind <> 'clip') RETURNING storage_key",
        [rec.id, mediaChanged],
      );
      // The manifest, staged-key release and old-key retirement settle together.
      await tx.query(
        "DELETE FROM processing_output_cleanup WHERE job_id = $1 AND claimed_at = $2::timestamptz",
        [job.id, job.claimedAt],
      );
      await retireProcessingOutputs(tx, rec.id, old);
      for (const o of outputs) await insertOutput(tx, rec.id, o);
      const [published] = await tx.query<{ revision: number }>(
        // The old notes went with the old files; new ones follow the new transcript.
        `UPDATE recordings SET processing = $2, processed_at = now(), progress = NULL, processing_error = NULL, skipped_tracks = $3, filters_failed = $4, rerun_requested = false, notes = 'off', notes_error = NULL, revision = revision + 1, published_media_version = $5, published_guest_video_recipe = $6,
          queued_export_recipe = CASE WHEN $7 AND NOT rerun_requested THEN NULL ELSE queued_export_recipe END
         WHERE id = $1 RETURNING revision`,
        [rec.id, rerun ? "queued" : "ready", JSON.stringify(skipped), JSON.stringify(filtersFailed), render.media_version, recipe, selection.mode === "full"],
      );
      await tx.query(
        `UPDATE deferred_guest_video_work SET state = 'stale'
         WHERE recording_id = $1 AND expected_revision <> $2 AND state IN ('queued', 'running', 'failed')`,
        [rec.id, published!.revision],
      );
      if (rerun) {
        await tx.query(`INSERT INTO jobs (id, type, recording_id) VALUES ($1, 'process_recording', $2)`, [newId("job"), rec.id]);
      } else if (this.opts.httpAsr || this.opts.whisper) {
        // Queued in the same transaction: a recording can't end up processed without its transcript job.
        await tx.query(
          `INSERT INTO jobs (id, type, recording_id) VALUES ($1, 'transcribe_recording', $2)
           ON CONFLICT (recording_id, type) WHERE status IN ('queued', 'running') DO NOTHING`,
          [newId("job"), rec.id],
        );
        await tx.query("UPDATE recordings SET transcript = 'queued' WHERE id = $1", [rec.id]);
      } else {
        await tx.query("UPDATE recordings SET transcript = 'off' WHERE id = $1", [rec.id]);
      }
      let rawRetentionMs = this.opts.rawRetentionMs;
      if (this.opts.cloud) {
        // The host's plan says how long each is kept. Counted from the first time the files were
        // ready: processing again doesn't buy more time.
        rawRetentionMs = await planRetention(tx, rec.id, Date.now());
      }
      // The studio's own rule: deleted this many days after the files are ready. It can only
      // bring the date forward, never past what a plan allows, and processing again doesn't move it later.
      const deleteAfterDays = studioSettings.parse(rec.settings).deleteAfterDays;
      if (deleteAfterDays && !rerun) {
        await tx.query(
          "UPDATE recordings SET keep_until = LEAST(coalesce(keep_until, 'infinity'::timestamptz), now() + make_interval(days => $2)) WHERE id = $1",
          [rec.id, deleteAfterDays],
        );
      }
      if (rawRetentionMs !== undefined) {
        // The originals go once the retention period is over (see purgeRaw).
        await tx.query(
          `INSERT INTO jobs (id, type, recording_id, run_after) VALUES ($1, 'purge_raw', $2, now() + make_interval(secs => $3))
           ON CONFLICT (recording_id, type) WHERE status IN ('queued', 'running')
           DO UPDATE SET run_after = EXCLUDED.run_after WHERE jobs.status = 'queued'`,
          [newId("job"), rec.id, rawRetentionMs / 1000],
        );
      }
      // Other software is told once the files are really there (not when they are about to be redone).
      if (!rerun) await emitWebhook(tx, rec.id, "recording.ready");
      throwIfCancelled();
      bodyDone = true;
      return rerun;
    }).catch(async (err) => {
      if (bodyDone) {
        console.error("[worker] publication outcome ambiguous; retained output keys:", outputs.map((output) => output.key));
        throw err;
      }
      // A commit can succeed even when the database connection reports failure.
      // Only remove keys that are confirmed absent from the published manifest.
      for (const output of outputs) {
        try {
          const [published] = await this.db.query("SELECT 1 FROM outputs WHERE recording_id = $1 AND storage_key = $2", [rec.id, output.key]);
          if (!published) await this.storage.delete([output.key]);
        } catch (cleanupError) {
          console.error("[worker] could not verify or remove unpublished file:", String(cleanupError));
        }
      }
      throw err;
    });
    if (rerun) this.kicked = true;
    else if (this.opts.httpAsr || this.opts.whisper) this.kicked = true; // pick the transcript up right after
  }

  /** Transcribe each person's audio separately (each track is one speaker), then merge by time. */
  private async transcribeRecording(rec: RecordingRow, work: string, job: JobRow) {
    const transcription = this.opts.httpAsr ?? this.opts.whisper;
    if (!transcription) throw new Error("Transcription is not configured on this worker");
    const processedAt = async (q: Queryable, lock = "") =>
      (await q.query<{ at: string | null }>(`SELECT processed_at::text AS at FROM recordings WHERE id = $1 ${lock}`, [rec.id]))[0]?.at ?? null;
    const audioFrom = await processedAt(this.db);
    const audio = (
      await this.db.query<{ storage_key: string; file_name: string; duration_ms: number | null }>(
        `SELECT o.storage_key, o.file_name, o.duration_ms FROM outputs o LEFT JOIN participants p ON p.id = o.participant_id
         WHERE o.recording_id = $1 AND o.kind = 'audio' ORDER BY p.created_at`,
        [rec.id],
      )
    ).filter((a) => !ORIGINAL_AUDIO.test(a.file_name));
    const speakers: SpeakerTranscript[] = [];
    for (const [i, a] of audio.entries()) {
      const speaker = a.file_name.replace(AUDIO_SUFFIX, "");
      await this.progress(rec, { stage: "transcribing", done: i, total: audio.length, current: speaker });
      const path = join(work, `speaker-${i}.${a.file_name.split(".").pop()}`);
      await this.storage.downloadTo(a.storage_key, path, currentCancelSignal());
      const { language, segments } = await transcribeAudio(path, {
        ...transcription,
        ffmpeg: this.opts.ffmpeg,
        durationMs: a.duration_ms ?? (rec.stopped_at == null ? null : rec.stopped_at - rec.started_at),
      });
      // The file name already holds the unique display name ("Sam (2) - audio.wav").
      speakers.push({ speaker, language, segments });
    }
    const lines = mergeSpeakers(speakers);
    const [studio] = await this.db.query<{ name: string; number: number | null }>(
      "SELECT st.name, r.number FROM recordings r JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id WHERE r.id = $1",
      [rec.id],
    );
    const recorded = new Date(rec.started_at).toISOString().slice(0, 10);
    const files: Array<{ name: string; type: string; body: string | Uint8Array }> = [
      { name: "Transcript.txt", type: "text/plain; charset=utf-8", body: toTxt(lines) },
      {
        name: "Transcript.docx",
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        body: toDocx(lines, {
          title: `Transcript: ${studio?.name ?? "Recording"}${studio?.number ? `, Recording ${studio.number}` : ""}`,
          subtitle: `Recorded ${recorded} · ${speakers.map((s) => s.speaker).join(", ")}`,
        }),
      },
      { name: "Transcript.srt", type: "application/x-subrip; charset=utf-8", body: toSrt(lines) },
      { name: "Transcript.vtt", type: "text/vtt; charset=utf-8", body: toVtt(lines) },
    ];
    const uploaded: Array<Parameters<typeof insertOutput>[2]> = [];
    for (const f of files) {
      const path = join(work, f.name);
      await writeFile(path, f.body);
      const id = newId("out");
      const key = `outputs/${rec.session_id}/${rec.id}/${id}.${f.name.split(".").pop()}`;
      throwIfCancelled();
      const bytes = await this.storage.uploadFrom(key, path, f.type, currentCancelSignal());
      uploaded.push({ id, key, bytes, kind: "transcript" as const, fileName: f.name, contentType: f.type, durationMs: null });
    }
    throwIfCancelled();
    await this.db.transaction(async (tx) => {
      // The files were redone while this ran: this transcript is of the old audio, so go again.
      const stale = (await processedAt(tx, "FOR UPDATE")) !== audioFrom;
      throwIfCancelled();
      const old = await tx.query<{ storage_key: string }>(
        "DELETE FROM outputs WHERE recording_id = $1 AND kind = 'transcript' RETURNING storage_key",
        [rec.id],
      );
      await retireProcessingOutputs(tx, rec.id, old);
      for (const o of uploaded) await insertOutput(tx, rec.id, o);
      await tx.query("UPDATE recordings SET transcript = 'ready', transcribed_at = now(), progress = NULL WHERE id = $1", [rec.id]);
      await tx.query("UPDATE jobs SET status = 'done', finished_at = now(), error = NULL WHERE id = $1", [job.id]);
      if (stale) {
        await tx.query(`INSERT INTO jobs (id, type, recording_id) VALUES ($1, 'transcribe_recording', $2)`, [newId("job"), rec.id]);
        await tx.query("UPDATE recordings SET transcript = 'queued' WHERE id = $1", [rec.id]);
        this.kicked = true;
      } else {
        await emitWebhook(tx, rec.id, "recording.transcribed");
      }
      if (!stale && this.hasNotesModel()) {
        // Notes are written from this transcript. Whether this account gets them (a local model,
        // or an outside one its owner allowed) is decided when the job runs.
        await queueNotes(tx, rec.id);
        this.kicked = true;
      }
      throwIfCancelled();
    });
  }

  private async lockClipClaim(tx: Queryable, job: JobRow) {
    // Serialize with recording changes and clip enqueue. A refunded attempt can
    // reuse its attempt number, so also check the timestamp returned by claim().
    await tx.query("SELECT id FROM recordings WHERE id = $1 FOR NO KEY UPDATE", [job.recording_id]);
    const [owned] = await tx.query(
      `SELECT 1 FROM jobs WHERE id = $1 AND status = 'running' AND attempts = $2
       AND run_after = $3::timestamptz AND locked_until > clock_timestamp() FOR UPDATE`,
      [job.id, job.attempts, job.claimedAt],
    );
    return !!owned;
  }

  private async finishClipBatch(job: JobRow, sourceMissing = false) {
    await this.db.transaction(async (tx) => {
      if (!await this.lockClipClaim(tx, job)) return;
      if (sourceMissing) {
        await tx.query("UPDATE clips SET status = 'failed' WHERE recording_id = $1 AND status = 'queued'", [job.recording_id]);
      }
      await tx.query(
        `UPDATE jobs SET status = CASE WHEN EXISTS (SELECT 1 FROM clips WHERE recording_id = $2 AND status = 'queued') THEN 'queued' ELSE 'done' END,
         attempts = 0, run_after = now(), locked_until = NULL, finished_at = CASE WHEN EXISTS
         (SELECT 1 FROM clips WHERE recording_id = $2 AND status = 'queued') THEN NULL ELSE now() END, error = NULL
         WHERE id = $1`,
        [job.id, job.recording_id],
      );
    });
  }

  private async failClip(job: JobRow, clipId: string) {
    return this.db.transaction(async (tx) => {
      if (!await this.lockClipClaim(tx, job)) return false;
      await tx.query("UPDATE clips SET status = 'failed' WHERE id = $1 AND status = 'queued'", [clipId]);
      return true;
    });
  }

  /** Cut every waiting clip of a recording out of its combined file (or its mix, without video). */
  private async cutClips(job: JobRow) {
    const [rec] = await this.db.query<{ id: string; session_id: string }>("SELECT id, session_id FROM recordings WHERE id = $1 AND deleted_at IS NULL", [job.recording_id]);
    const clips = rec
      ? await this.db.query<{ id: string; start_ms: number; end_ms: number; title: string; shape: ClipShape; captions: boolean }>("SELECT id, start_ms, end_ms, title, shape, captions FROM clips WHERE recording_id = $1 AND status = 'queued' ORDER BY created_at", [rec.id])
      : [];
    const [source] = rec ? await this.db.query<{ storage_key: string; file_name: string }>("SELECT storage_key, file_name FROM outputs WHERE recording_id = $1 AND kind = 'combined' LIMIT 1", [rec.id]) : [];
    if (!rec || clips.length === 0 || !source) {
      await this.finishClipBatch(job, !!rec && !source);
      return;
    }
    let work = "";
    const srcExt = source.file_name.split(".").pop()!.toLowerCase();
    const kind = srcExt === "mp4" ? ("video" as const) : srcExt === "flac" ? ("flac" as const) : ("wav" as const);
    const ext = kind === "video" ? "mp4" : kind;
    const type = kind === "video" ? "video/mp4" : kind === "flac" ? "audio/flac" : "audio/wav";
    try {
      work = await makeTemporaryDirectory("clips");
      const src = join(work, `source.${srcExt}`);
      await this.storage.downloadTo(source.storage_key, src, currentCancelSignal());
      // Square and vertical clips are built from each person's own camera file; captions from the transcript.
      const people: string[] = [];
      if (kind === "video" && clips.some((c) => c.shape !== "wide")) {
        const videos = await this.db.query<{ id: string; storage_key: string }>("SELECT id, storage_key FROM outputs WHERE recording_id = $1 AND kind = 'video' ORDER BY file_name, id", [rec.id]);
        for (const v of videos) {
          const path = join(work, `person-${v.id}.mp4`);
          await this.storage.downloadTo(v.storage_key, path, currentCancelSignal());
          people.push(path);
        }
      }
      let cues: Cue[] | null = null;
      if (kind === "video" && clips.some((c) => c.captions)) {
        const [vtt] = await this.db.query<{ storage_key: string }>("SELECT storage_key FROM outputs WHERE recording_id = $1 AND kind = 'transcript' AND file_name = 'Transcript.vtt'", [rec.id]);
        if (vtt) {
          const path = join(work, "transcript.vtt");
          await this.storage.downloadTo(vtt.storage_key, path, currentCancelSignal());
          cues = parseVtt(await readFile(path, "utf8"));
        }
      }
      const [studio] = await this.db.query<{ settings: unknown }>("SELECT st.settings FROM studios st JOIN sessions s ON s.studio_id = st.id WHERE s.id = $1", [rec.session_id]);
      const fps = ffmpegFrameRate(studioSettings.parse(studio?.settings ?? {}).frameRate);
      for (const clip of clips) {
        const { shape } = clip;
        // A missing transcript is different from a transcript with no speech.
        if ((clip.captions && cues === null) || (shape !== "wide" && people.length === 0)) {
          if (!await this.failClip(job, clip.id)) return;
          continue;
        }
        const out = join(work, `${clip.id}.${ext}`);
        try {
          const [from, to] = [Number(clip.start_ms), Number(clip.end_ms)];
          let ass: string | null = null;
          if (clip.captions && cues?.length) {
            ass = join(work, `${clip.id}.ass`);
            await writeFile(ass, captionsAss(cues, from, to, shape));
          }
          const args = kind === "video" && (shape !== "wide" || ass) ? shapedClipArgs({ combined: src, people, out, startMs: from, endMs: to, shape, ass, fps }) : clipArgs(src, out, from, to, kind);
          await runFfmpeg(this.opts.ffmpeg, args, { timeoutMs: 10 * 60 * 1000, watchProgress: true });
          const id = newId("out");
          const key = `outputs/${rec.session_id}/${rec.id}/${id}.${ext}`;
          throwIfCancelled();
          // Reserve the key before storage can receive bytes. The sweep can
          // reclaim it if this worker exits before publication commits.
          const reserved = await this.db.transaction(async (tx) => {
            if (!await this.lockClipClaim(tx, job)) return false;
            await tx.query(
              "INSERT INTO processing_output_cleanup (storage_key, recording_id, job_id, claimed_at) VALUES ($1, $2, $3, $4)",
              [key, rec.id, job.id, job.claimedAt],
            );
            return true;
          });
          if (!reserved) return;
          throwIfCancelled();
          const bytes = await this.storage.uploadFrom(key, out, type, currentCancelSignal());
          throwIfCancelled();
          const publication = await this.db.transaction(async (tx) => {
            if (!await this.lockClipClaim(tx, job)) return "lost";
            // Deleted while it was being cut: the file isn't wanted.
            const [still] = await tx.query("SELECT 1 FROM clips WHERE id = $1 AND status = 'queued' FOR UPDATE", [clip.id]);
            throwIfCancelled();
            if (!still) return "discard";
            await insertOutput(tx, rec.id, { id, key, bytes, kind: "clip", fileName: clipFileName({ startMs: Number(clip.start_ms), endMs: Number(clip.end_ms), title: clip.title, shape }, ext), contentType: type, durationMs: Number(clip.end_ms) - Number(clip.start_ms) });
            await tx.query("UPDATE clips SET status = 'ready', output_id = $2 WHERE id = $1", [clip.id, id]);
            await tx.query("DELETE FROM processing_output_cleanup WHERE storage_key = $1", [key]);
            throwIfCancelled();
            return "kept";
          });
          if (publication !== "kept") await this.discardOutput(key);
          if (publication === "lost") return;
        } catch (err) {
          if (!(err instanceof FfmpegError) || isStorageFailure(err)) throw err;
          console.error(`[worker] clip ${clip.id} of ${rec.id} failed: ${err.message}`);
          if (!await this.failClip(job, clip.id)) return;
        }
      }
      await this.finishClipBatch(job);
    } catch (err) {
      if (this.shuttingDown) return;
      const again = job.attempts < (this.opts.maxAttempts ?? 3);
      console.error(`[worker] clip_recording ${job.id} attempt ${job.attempts} failed:`, String(err).slice(0, 300));
      await this.db.transaction(async (tx) => {
        if (!await this.lockClipClaim(tx, job)) return;
        const error = String(err).slice(0, 500);
        if (again) {
          await tx.query(
            "UPDATE jobs SET status = 'queued', locked_until = NULL, run_after = now() + make_interval(secs => $2), error = $3 WHERE id = $1",
            [job.id, 30 * job.attempts, error],
          );
          return;
        }
        await tx.query("UPDATE jobs SET status = 'failed', finished_at = now(), locked_until = NULL, error = $2 WHERE id = $1", [job.id, error]);
        await tx.query("UPDATE clips SET status = 'failed' WHERE recording_id = $1 AND id = ANY($2::text[]) AND status = 'queued'", [rec.id, clips.map((clip) => clip.id)]);
        const [waiting] = await tx.query("SELECT 1 FROM clips WHERE recording_id = $1 AND status = 'queued' LIMIT 1", [rec.id]);
        if (waiting) await queueClips(tx, rec.id);
      });
    } finally {
      if (work) await rm(work, { recursive: true, force: true });
      this.opts.onChange?.(rec.session_id);
    }
  }

  /**
   * The studio's logo as a PNG in the work folder, when it is to go on the combined video and
   * (on Tapry Cloud) the plan covers branding. A logo that can't be read is left off: it must
   * never cost anyone their video.
   */
  private async logoFor(recordingId: string, work: string): Promise<string | undefined> {
    try {
      const logo = await videoLogo(this.db, recordingId);
      if (!logo) return undefined;
      if (this.opts.cloud && !(await planOfRecording(this.db, recordingId, Date.now())).branding) return undefined;
      const raw = join(work, `logo.${logo.type.split("/")[1]}`);
      const png = join(work, "logo.png");
      await writeFile(raw, logo.bytes);
      await runFfmpeg(this.opts.ffmpeg, ["-y", "-hide_banner", "-nostdin", "-i", raw, "-frames:v", "1", png], { timeoutMs: 30_000 });
      return png;
    } catch {
      return undefined;
    }
  }

  private models: { local: NotesModel | null; outside: NotesModel | null } | undefined;
  private notesModels() {
    return (this.models ??= this.opts.notesModels ?? notesModels(this.opts.notes));
  }
  private hasNotesModel() {
    const m = this.notesModels();
    return !!(m.local || m.outside);
  }

  /**
   * AI notes from a finished transcript: read Transcript.txt, have the model the account may use
   * write the notes, and save them as "Notes.md". No model for this account: nothing is written
   * and nothing is sent anywhere. The transcript's text never reaches a log.
   */
  private async writeNotes(job: JobRow) {
    const finish = (status: "done" | "failed", error: string | null = null) =>
      this.db.query("UPDATE jobs SET status = $2, finished_at = now(), error = $3 WHERE id = $1", [job.id, status, error]);
    const [rec] = await this.db.query<{ id: string; session_id: string; transcript: string; transcribed_at: string | null; number: number | null; studio: string }>(
      `SELECT r.id, r.session_id, r.transcript, r.transcribed_at::text AS transcribed_at, r.number, st.name AS studio
       FROM recordings r JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id
       WHERE r.id = $1 AND r.deleted_at IS NULL`,
      [job.recording_id],
    );
    const [source] = rec
      ? await this.db.query<{ storage_key: string; bytes: string }>(
          "SELECT storage_key, bytes FROM outputs WHERE recording_id = $1 AND kind = 'transcript' AND file_name = 'Transcript.txt'",
          [rec.id],
        )
      : [];
    const model = rec && rec.transcript === "ready" && source ? await notesModelFor(this.db, rec.id, this.notesModels(), { cloud: !!this.opts.cloud, now: Date.now() }) : null;
    if (!rec || !model || !source) {
      if (rec) await this.db.query("UPDATE recordings SET notes = 'off', notes_error = NULL WHERE id = $1 AND notes IN ('queued', 'processing')", [rec.id]);
      await finish("done");
      if (rec) this.opts.onChange?.(rec.session_id);
      return;
    }
    await this.db.query("UPDATE recordings SET notes = 'processing', notes_error = NULL WHERE id = $1", [rec.id]);
    this.opts.onChange?.(rec.session_id);
    let work = "";
    const started = Date.now();
    try {
      work = await makeTemporaryDirectory("notes");
      // Checked by size before reading: a transcript too long for the model is never loaded.
      if (Number(source.bytes) > NOTES_MAX_CHARS * 4) throw new NotesError("too_long", false);
      const transcriptPath = join(work, "transcript.txt");
      await this.storage.downloadTo(source.storage_key, transcriptPath, currentCancelSignal());
      throwIfCancelled();
      const written = await model.generate({
        title: `${rec.studio}${rec.number ? `, Recording ${rec.number}` : ""}`,
        transcript: await readFile(transcriptPath, "utf8"),
      });
      const footer = `\n---\n\nA draft written by ${model.where === "local" ? "an AI model on this server" : "an outside AI model"} (${model.name}) from the transcript, which is machine-made too. Check names, quotes and times against the recording before you publish.\n`;
      const path = join(work, NOTES_FILE);
      await writeFile(path, written + footer);
      const id = newId("out");
      const key = `outputs/${rec.session_id}/${rec.id}/${id}.md`;
      const type = "text/markdown; charset=utf-8";
      throwIfCancelled();
      const bytes = await this.storage.uploadFrom(key, path, type, currentCancelSignal());
      throwIfCancelled();
      const published = await this.db.transaction(async (tx) => {
        const [now] = await tx.query<{ transcript: string; transcribed_at: string | null; deleted: boolean }>(
          "SELECT transcript, transcribed_at::text AS transcribed_at, deleted_at IS NOT NULL AS deleted FROM recordings WHERE id = $1 FOR UPDATE",
          [rec.id],
        );
        throwIfCancelled();
        // Deleted, or its transcript was redone meanwhile: these notes are of something that is gone.
        if (!now || now.deleted || now.transcript !== "ready" || now.transcribed_at !== rec.transcribed_at) {
          await tx.query("UPDATE jobs SET status = 'done', finished_at = now(), error = NULL WHERE id = $1", [job.id]);
          return false;
        }
        const old = await tx.query<{ storage_key: string }>("DELETE FROM outputs WHERE recording_id = $1 AND kind = 'notes' RETURNING storage_key", [rec.id]);
        await retireProcessingOutputs(tx, rec.id, old);
        await insertOutput(tx, rec.id, { id, key, bytes, kind: "notes", fileName: NOTES_FILE, contentType: type, durationMs: null });
        await tx.query("UPDATE recordings SET notes = 'ready', notes_error = NULL WHERE id = $1", [rec.id]);
        await tx.query("UPDATE jobs SET status = 'done', finished_at = now(), error = NULL WHERE id = $1", [job.id]);
        throwIfCancelled();
        return true;
      });
      if (!published) await this.discardOutput(key);
      console.log(`[worker] notes_recording ${job.id} for ${rec.id} done in ${((Date.now() - started) / 1000).toFixed(1)} s (${model.where} model)`);
    } catch (err) {
      if (this.shuttingDown) return;
      // The reason by code only: an error's message could quote the transcript.
      const problem = err instanceof NotesError ? err : new NotesError("failed", true, err instanceof Error ? err.name : "unknown");
      const again = problem.retry && job.attempts < (this.opts.maxAttempts ?? 3);
      console.error(`[worker] notes_recording ${job.id} attempt ${job.attempts} failed: ${problem.message}`);
      if (again) {
        await this.db.query("UPDATE jobs SET status = 'queued', run_after = now() + make_interval(secs => $3), error = $2 WHERE id = $1", [job.id, problem.message, 60 * job.attempts]);
        await this.db.query("UPDATE recordings SET notes = 'queued' WHERE id = $1", [rec.id]);
      } else {
        await finish("failed", problem.message);
        await this.db.query("UPDATE recordings SET notes = 'failed', notes_error = $2 WHERE id = $1", [rec.id, NOTES_ERROR_TEXT[problem.code]]);
      }
    } finally {
      if (work) await rm(work, { recursive: true, force: true });
      this.opts.onChange?.(rec.session_id);
    }
  }

  /** What the job is doing now, for the host's timeline. Best effort: progress never fails a job. */
  private async progress(rec: Pick<RecordingRow, "id" | "session_id">, p: RecordingProgress) {
    await this.db
      .query("UPDATE recordings SET progress = $2 WHERE id = $1", [rec.id, JSON.stringify(p)])
      .catch((err) => console.error("[worker] could not save progress:", String(err)));
    this.opts.onChange?.(rec.session_id);
  }

  private async discardOutput(key: string) {
    await this.storage.delete([key]).catch((err) => console.error("[worker] could not remove unpublished file:", String(err)));
  }

  private async readRenderInputs(
    tx: Queryable, recordingId: string, guest?: { id: string; applyFilters: boolean }, applyFilters = guest?.applyFilters,
  ) {
    const params = [recordingId, guest?.id ?? null, applyFilters ?? null];
    const tracks = await tx.query<{ id: string; participant_id: string; display_name: string; role: "host" | "guest"; kind: "audio" | "video" | "screen"; started_at: number; filters: unknown; missing_count: number }>(
      `SELECT t.id, t.participant_id, p.display_name, p.role, t.kind, t.started_at, coalesce(cardinality(t.missing_seqs), 0)::int AS missing_count,
              CASE WHEN coalesce($3::boolean, r.apply_filters) THEN t.filters END AS filters
       FROM tracks t JOIN recordings r ON r.id = t.recording_id JOIN participants p ON p.id = t.participant_id
       WHERE t.recording_id = $1 AND t.kind <> 'mask'
         AND ($2::text IS NULL OR (t.participant_id = $2 AND t.kind IN ('audio', 'video')))
         AND EXISTS (SELECT 1 FROM chunks c WHERE c.track_id = t.id)
       ORDER BY p.created_at, t.kind`,
      params,
    );
    // A recovered mask can still cover its readable prefix.
    const masks = await tx.query<{ id: string; participant_id: string; started_at: number; status: "complete" | "interrupted"; last_seq: number | null; missing_count: number }>(
      `SELECT t.id, t.participant_id, t.started_at, t.status, t.last_seq, coalesce(cardinality(t.missing_seqs), 0)::int AS missing_count
       FROM tracks t
       WHERE t.recording_id = $1 AND t.kind = 'mask'
         AND t.status IN ('complete', 'interrupted')
         AND ($2::text IS NULL OR t.participant_id = $2)
         AND (t.last_seq >= 0 OR cardinality(t.missing_seqs) > 0 OR EXISTS (SELECT 1 FROM chunks c WHERE c.track_id = t.id))`,
      params.slice(0, 2),
    );

    // Each person's filters over the recording, from their choices and when they made them.
    // One choice throughout applies to the whole file as it always did; a choice that changed
    // is applied stretch by stretch. Recordings from before choices were timed have none here,
    // and their tracks' own filters apply whole.
    const changes = await tx.query<{ participant_id: string; at_ms: number; filters: unknown }>(
      `SELECT f.participant_id, f.at_ms, f.filters FROM filter_changes f JOIN recordings r ON r.id = f.recording_id
       WHERE f.recording_id = $1 AND ($2::text IS NULL OR f.participant_id = $2)
         AND coalesce($3::boolean, r.apply_filters) ORDER BY f.at_ms, f.id`,
      params,
    );
    const chunks = new Map<string, RenderChunk[]>();
    if (tracks.length > 0) {
      const rows = await tx.query<RenderChunk>(
        "SELECT track_id, seq, storage_key, end_ts, bytes FROM chunks WHERE track_id = ANY($1::text[]) ORDER BY track_id, seq",
        [[...tracks, ...masks.filter((m) => m.missing_count === 0)].map(({ id }) => id)],
      );
      for (const row of rows) {
        const track = chunks.get(row.track_id);
        if (track) track.push(row);
        else chunks.set(row.track_id, [row]);
      }
    }
    return { tracks, masks, changes, chunks };
  }

  private async collectRenderInputs(
    rec: Omit<RecordingRow, "settings">,
    work: string,
    { tracks, masks, changes, chunks }: Awaited<ReturnType<JobRunner["readRenderInputs"]>>,
    reportProgress: boolean,
  ) {
    if (tracks.length === 0) throw new Error("No uploaded media for this recording");
    // Provisional estimate, not a reservation: 5x compressed inputs exceeds the
    // sampled 3.65x NVENC peak by about 37%; the first 10.5 minutes were unsampled.
    // PCM audio and a 5 GiB reserve are additional. CRF parts, longer or different
    // recordings, and concurrent writers remain content dependent.
    const sourceBytes = [...chunks.values()].flat().reduce((sum, c) => sum + Number(c.bytes), 0);
    const seconds = Math.max(1, ((rec.stopped_at ?? [...chunks.values()].flat().reduce((latest, c) => Math.max(latest, Number(c.end_ts)), rec.started_at)) - rec.started_at) / 1000);
    const audios = new Set(tracks.filter((t) => t.kind === "audio").map((t) => t.participant_id)).size;
    const required = 5 * 1024 ** 3 + 5 * sourceBytes + seconds * 96_000 * (audios ? 2 * audios + 2 : 0);
    const available = await freeBytes(work);
    if (available === null) throw new Error("Cannot determine free scratch space before processing");
    if (available < required) throw new InsufficientScratchSpace(`Insufficient scratch space on ${dirname(work)}: need about ${Math.ceil(required / 1024 ** 3)} GiB, available ${Math.floor(available / 1024 ** 3)} GiB free. Original recordings are kept. Free space on the server, then use Process again.`);

    const timelines = new Map<string, ReturnType<typeof filterTimeline>>();
    for (const id of new Set(changes.map((c) => c.participant_id))) {
      timelines.set(id, filterTimeline(changes.filter((c) => c.participant_id === id).map((c) => ({ atMs: Number(c.at_ms), filters: filtersFor(c.filters).filters ?? null }))));
    }

    const inputs: TrackInput[] = [];
    let lastEnd = rec.started_at;
    const hasSequenceGap = (parts: RenderChunk[]) =>
      parts.some((c, n) => n === 0 ? c.seq !== 0 : c.seq !== parts[n - 1]!.seq + 1);
    /** A track's chunks from storage, joined in order. */
    const collect = async (trackId: string) => {
      const parts = chunks.get(trackId) ?? [];
      const dir = join(work, trackId);
      await mkdir(dir);
      const paths: string[] = [];
      for (const c of parts) {
        throwIfCancelled();
        const path = join(dir, `${String(c.seq).padStart(8, "0")}.chunk`);
        await this.storage.downloadTo(c.storage_key, path, currentCancelSignal());
        paths.push(path);
      }
      const rawPath = join(work, `${trackId}.raw`);
      throwIfCancelled();
      await concatChunks(paths, rawPath);
      await rm(dir, { recursive: true, force: true });
      return {
        rawPath,
        hasGaps: hasSequenceGap(parts),
        endTs: parts.reduce((end, c) => Math.max(end, c.end_ts), 0),
      };
    };
    type CollectedMask = MaskInput | "missingChunks" | null;
    const collectedMasks = new Map<string, CollectedMask>();
    const collectMask = async (mask: typeof masks[number]): Promise<CollectedMask> => {
      const cached = collectedMasks.get(mask.id);
      if (cached !== undefined) return cached;
      const parts = chunks.get(mask.id) ?? [];
      let result: CollectedMask = null;
      // MediaRecorder chunks are pieces of one container. A missing piece can break
      // decoding or alignment for later bytes, so only intact streams reach FFmpeg.
      if (mask.missing_count > 0 || hasSequenceGap(parts) || (mask.last_seq ?? -1) > (parts.at(-1)?.seq ?? -1)) {
        result = "missingChunks";
      } else if (parts.length) {
        try {
          const { rawPath } = await collect(mask.id);
          result = { rawPath, offsetMs: mask.started_at - rec.started_at, interrupted: mask.status === "interrupted" };
        } catch (err) {
          throwIfCancelled();
          console.error(`[worker] could not fetch a mask of ${rec.id}:`, String(err).slice(0, 300));
        }
      }
      collectedMasks.set(mask.id, result);
      return result;
    };
    for (const [i, t] of tracks.entries()) {
      if (reportProgress) await this.progress(rec, { stage: "collecting", done: i, total: tracks.length, current: t.display_name });
      const { rawPath, hasGaps, endTs } = await collect(t.id);
      lastEnd = Math.max(lastEnd, endTs);
      // A shared screen is kept as it was: a person's look is for their camera.
      const timeline = t.kind === "screen" ? {} : timelines.get(t.participant_id);
      const filters = t.kind === "screen" ? undefined : timeline ? timeline.whole : filtersFor(t.filters).filters;
      const spans = timeline?.spans;
      const timedBlur = spans?.some((s) => s.filters.background === "blur");
      const candidates = t.kind === "video" && (timedBlur || filters?.background === "blur")
        ? masks.filter((m) => m.participant_id === t.participant_id) : [];
      // Timed blur uses each mask for its own coverage. A single choice pairs each
      // camera piece with the mask whose recorder started nearest to it.
      if (!timedBlur) {
        candidates.sort((a, b) => Math.abs(a.started_at - t.started_at) - Math.abs(b.started_at - t.started_at));
        candidates.splice(1);
      }
      const blurMasks: MaskInput[] = [];
      let blurForMissingMask = false;
      for (const candidate of candidates) {
        const mask = await collectMask(candidate);
        if (mask === "missingChunks") blurForMissingMask = true;
        else if (mask) blurMasks.push(mask);
      }
      inputs.push({
        trackId: t.id,
        participantId: t.participant_id,
        participantName: t.display_name,
        kind: t.kind,
        rawPath,
        offsetMs: t.started_at - rec.started_at,
        hasGaps: hasGaps || t.missing_count > 0,
        endOffsetMs: endTs - rec.started_at,
        ...(filters && { filters }),
        ...(spans && { filterSpans: spans }),
        ...(blurMasks.length > 0 && (timedBlur ? { masks: blurMasks } : { mask: blurMasks[0] })),
        ...(blurForMissingMask && { blurForMissingMask }),
      });
    }

    return { inputs, lastEnd, collectedMasks };
  }

  private async render(rec: RecordingRow, work: string, job: JobRow, source: Awaited<ReturnType<JobRunner["readRenderInputs"]>> & {
    queued_export_recipe: QueuedExportRecipe | null;
  }) {
    const { inputs, lastEnd, collectedMasks } = await this.collectRenderInputs(rec, work, source, true);
    const { tracks } = source;
    const settings = studioSettings.parse(source.queued_export_recipe?.settings ?? rec.settings);
    const selection = parseExportSelection(
      this.opts.rawRetentionMs !== 0 && source.queued_export_recipe ? settings.exportSelection : undefined,
    );
    const skipped: Array<{ name: string; kind: "audio" | "video" | "screen" }> = [];
    // A camera or microphone track that was started and finished with nothing in it (a recorder
    // that never produced a piece: seen from Safari on a recording of a second or two). Left
    // out silently, the person simply had no file and nobody knew: it is named like any other
    // part that couldn't be read. Not when another piece of theirs of that kind has something.
    const empty = await this.db.query<{ participant_id: string; display_name: string; kind: "audio" | "video" | "screen" }>(
      `SELECT DISTINCT t.participant_id, p.display_name, t.kind
       FROM tracks t JOIN participants p ON p.id = t.participant_id
       WHERE t.recording_id = $1 AND t.kind <> 'mask' AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.track_id = t.id)`,
      [rec.id],
    );
    for (const e of empty) {
      if (tracks.some((t) => t.participant_id === e.participant_id && t.kind === e.kind)) continue;
      console.error(`[worker] ${rec.id}: ${e.kind} track of ${e.participant_id} has nothing in it`);
      skipped.push({ name: e.display_name, kind: e.kind });
    }
    const filtersFailed: Array<Omit<FilterFailure, "participantId">> = [];
    const files = await renderRecording(inputs, {
      // Metadata in the log, never the name. One bad upload must not cost everyone their files.
      onSkipped: (s: SkippedTrack) => {
        console.error(`[worker] left ${s.kind} ${s.trackId ?? ""} out of ${rec.id}: ${s.reason.slice(0, 500)}`);
        if (s.kind !== "combined" && s.participantName) skipped.push({ name: s.participantName, kind: s.kind });
      },
      // Persist the notices for the host without participant IDs.
      onFilterFailed: ({ name, kind, blurFallbackMs }) => filtersFailed.push({
        name, kind, ...(blurFallbackMs !== undefined && { blurFallbackMs }),
      }),
      ffmpeg: this.opts.ffmpeg,
      ffprobe: this.opts.ffprobe,
      videoEncoder: this.opts.videoEncoder,
      videoHwaccel: this.opts.videoHwaccel,
      onVideoEncoder: ({ requested, actual, fallback }) => {
        if (requested !== "libx264") console.info(`[worker] ${rec.id}: video encoder ${actual}${fallback ? ` (${fallback})` : ""}`);
      },
      onDirectCompositionFallback: (event) => console.warn(JSON.stringify({ ...event, recordingId: rec.id })),
      workDir: join(work, "out"),
      durationMs: Math.max(1000, (rec.stopped_at ?? lastEnd) - rec.started_at),
      videoQuality: settings.videoQuality,
      frameRate: settings.frameRate,
      font: this.opts.font,
      nameLabels: settings.nameLabels,
      combinedLayout: settings.combinedLayout,
      logoPath: await this.logoFor(rec.id, work),
      loudness: settings.levelLoudness ? PODCAST_LOUDNESS : null,
      audioFormat: settings.audioFormat,
      onProgress: (p) => void this.progress(rec, { stage: "rendering", ...p }),
    });
    if (!hasRequiredExports(files)) throw new Error("Required combined export is missing or has the wrong format");
    // Inputs and masks are no longer read after the pipeline returns.
    const maskPaths = [...collectedMasks.values()].flatMap((m) => m && m !== "missingChunks" ? [m.rawPath] : []);
    const rawPaths = new Set([...inputs.map((t) => t.rawPath), ...maskPaths]);
    await Promise.all([...rawPaths].map((path) => rm(path, { force: true })));


    const guestIds = new Set(tracks.filter((track) => track.role === "guest").map((track) => track.participant_id));
    const deferredGuestIds = new Set<string>();
    // The compositor currently needs temporary per-person camera renders. Keep those
    // inputs in scratch and leave the published guest MP4 to the deferred worker.
    const publish = files.filter((file) => {
      if (selection.mode !== "combined-first" || file.kind !== "video" || !file.participantId || !guestIds.has(file.participantId)) return true;
      deferredGuestIds.add(file.participantId);
      return false;
    });
    const stages = publish.map((file) => {
      const id = newId("out");
      const ext = file.path.split(".").pop();
      return { ...file, id, key: `outputs/${rec.session_id}/${rec.id}/${id}.${ext}` };
    });
    if (stages.length) {
      const reserved = await this.db.query(
        `INSERT INTO processing_output_cleanup (storage_key, recording_id, job_id, claimed_at)
         SELECT keys.storage_key, j.recording_id, j.id, j.run_after
         FROM jobs j CROSS JOIN unnest($4::text[]) AS keys(storage_key)
         WHERE j.id = $1 AND j.status = 'running' AND j.attempts = $2 AND j.run_after = $3::timestamptz
         RETURNING storage_key`,
        [job.id, job.attempts, job.claimedAt, stages.map((f) => f.key)],
      );
      if (reserved.length !== stages.length) throw new ProcessingClaimLost();
    }
    const uploaded = [];
    for (const [i, f] of stages.entries()) {
      await this.progress(rec, { stage: "saving", done: i, total: stages.length, current: null });
      throwIfCancelled();
      const bytes = await this.storage.uploadFrom(f.key, f.path, f.contentType, currentCancelSignal());
      if (bytes <= 0) throw new Error("Rendered export is empty");
      uploaded.push({ ...f, bytes });
      if (!stages.slice(i + 1).some((later) => later.path === f.path)) await rm(f.path, { force: true });
    }
    for (const kind of ["audio", "video"] as const) {
      const count = filtersFailed.filter((f) => f.kind === kind && f.blurFallbackMs === undefined).length;
      if (count) console.error(`[worker] filters couldn't be applied in ${rec.id}: ${count} ${kind} file(s) left as recorded`);
    }
    return { outputs: uploaded, skipped, filtersFailed, settings, selection, deferredGuestIds: [...deferredGuestIds] };
  }
}

/** The combined file follows the rendered tracks; a studio's current settings may have changed. */
function hasRequiredExports(files: ReadonlyArray<{ kind: string; contentType: string }>, hasDeferredVideo = false): boolean {
  const combined = files.filter((file) => file.kind === "combined");
  if (combined.length !== 1) return false;
  if (hasDeferredVideo || files.some((file) => file.kind === "video" || file.kind === "screen")) {
    return combined[0]!.contentType === "video/mp4";
  }
  return files.some((file) => file.kind === "audio") && ["audio/wav", "audio/flac"].includes(combined[0]!.contentType);
}

/** A track's stored filters for the pipeline; nothing when there are none, or they can't be read (then: as recorded). */
function filtersFor(stored: unknown): { filters?: TrackFilters } {
  if (stored === null || stored === undefined) return {};
  const parsed = trackFilters.safeParse(typeof stored === "string" ? JSON.parse(stored) : stored);
  return parsed.success ? { filters: parsed.data } : {};
}

async function insertOutput(
  tx: Queryable,
  recordingId: string,
  o: { id: string; participantId?: string; trackId?: string; kind: string; fileName: string; contentType: string; key: string; bytes: number; durationMs: number | null },
) {
  await tx.query(
    `INSERT INTO outputs (id, recording_id, participant_id, track_id, kind, file_name, content_type, storage_key, bytes, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [o.id, recordingId, o.participantId ?? null, o.trackId ?? null, o.kind, o.fileName, o.contentType, o.key, o.bytes, o.durationMs],
  );
}
