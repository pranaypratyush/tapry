import { randomUUID } from "node:crypto";
import type { FilterFailure } from "@tapry/worker";
import { parseExportSelection, studioSettings, type ExportSelection, type OwnRecordings, type StudioSettings } from "@tapry/shared";
import type { User } from "./auth";
import type { Db, Queryable } from "./db";
import { ApiError } from "./errors";
import { newId } from "./ids";
import type { Participant } from "./live";
import type { Storage } from "./storage";
import { TimelineExports } from "./timeline-export";
import { ZIP_IDLE_MS, ZIP_MAX_MS } from "./zip-stream";

/** See `maybeEnqueue`: the most a mask still uploading holds processing back. */
/** What a recording says after its host stopped its files being made. */
export const PROCESSING_STOPPED_TEXT = "You stopped this before the files were finished. The uploads are safe: process it again whenever you like.";

export const MASK_GRACE_MS = 15_000;

/** Persists scheduling in the caller's transaction. Invoke the returned notification after commit. */
export type ScheduleProcessing = (recordingId: string, tx: Queryable) => Promise<(() => void) | undefined>;

export type ProcessingStatus = "pending" | "queued" | "processing" | "ready" | "failed";

export type PublishedGuestVideoRecipe = Pick<StudioSettings, "videoQuality" | "frameRate" | "levelLoudness"> & {
  selection?: ExportSelection;
  applyFilters: boolean;
  deferredGuestIds?: string[];
};

export interface DeferredGuestVideoWork {
  expected_revision: number;
  guest_id: string;
  recipe: PublishedGuestVideoRecipe & { selection: ExportSelection };
  state: "queued" | "running" | "done" | "failed" | "stale" | "cancelled";
}

export type DeferredGuestVideoAction = { action: "cancel" } | { action: "delete"; outputId: string };

export interface QueuedExportRecipe {
  settings: Partial<StudioSettings>;
  applyFilters: boolean;
}

export interface DeferredGuestVideoSummary {
  guestId: string;
  name: string;
  state: "available" | "queued" | "running" | "ready" | "failed" | "stale" | "cancelled" | "stopping";
  outputId?: string;
}

const originalsRemoved = () => new ApiError(409, "originals_removed", "The original uploads were removed after the retention period, so this recording can't be processed again");

/** A running job's step: collecting the uploads, rendering file `done + 1` of `total`, saving, transcribing. */
export interface RecordingProgress {
  stage: "collecting" | "rendering" | "saving" | "transcribing";
  done: number;
  total: number;
  /** "Sam's audio": the file or person being worked on. */
  current: string | null;
}

export interface RecordingSummary {
  id: string;
  /** "Recording 41": numbered per studio, in the order they were recorded. */
  number: number;
  sessionId: string;
  status: "recording" | "stopped";
  processing: ProcessingStatus;
  processingError: string | null;
  /** People's tracks left out of the files because they couldn't be read. Their uploads are kept. */
  skippedTracks: Array<{ name: string; kind: "audio" | "video" | "screen" }>;
  /** Which set of files this is: 1 for the first, one more each time they are made again. 0: none yet. */
  revision: number;
  deferredGuestVideos?: DeferredGuestVideoSummary[];
  /** Whether the current uploads match the revision that can serve deferred work. */
  guestVideoSourceCurrent?: boolean;
  /** off: transcription not configured on this server. */
  transcript: "off" | "queued" | "processing" | "ready" | "failed";
  /** AI notes (written from the transcript). off: none asked for, or not turned on. */
  notes: "off" | "queued" | "processing" | "ready" | "failed";
  /** Why the notes couldn't be written, in words; null otherwise. */
  notesError: string | null;
  startedAt: number;
  stoppedAt: number | null;
  tracks: number;
  /** Tracks whose upload isn't confirmed yet (a guest may still be uploading, or gone). */
  incompleteTracks: number;
  /** The processing timeline (ms since 1970): when each step finished, null until it has. */
  uploadedAt: number | null;
  processingStartedAt: number | null;
  processedAt: number | null;
  transcribedAt: number | null;
  /** What the running job is doing now, for a progress bar; null when no job runs. */
  progress: RecordingProgress | null;
  /** Space used in storage: uploaded chunks plus processed files. */
  bytes: number;
  /** The original uploads were removed after the retention period; only the processed files remain. */
  rawDeleted: boolean;
  /** Tapry Cloud: when this recording is deleted under its plan (ms since 1970). Null: kept until someone deletes it. */
  keepUntil: number | null;
  /** Someone in it chose filters (look, touch-up, noise removal), so the files can be made with or without. */
  hasFilters: boolean;
  /** Whether processing applies people's filters (default), or leaves the files as recorded. */
  applyFilters: boolean;
  /** Missed filters and whole-frame blur notices from the last render. */
  filtersFailed: Array<Omit<FilterFailure, "participantId">>;
  /** Everyone who recorded in it, host first, with how far their upload got. */
  people: Array<{
    participantId: string;
    name: string;
    role: "host" | "guest";
    tracks: number;
    /** Tracks whose upload the server has confirmed complete. */
    completeTracks: number;
    missingTracks?: number;
    bytes: number;
  }>;
  outputs: Array<{ id: string; kind: "audio" | "video" | "screen" | "combined" | "transcript" | "notes" | "clip"; fileName: string; bytes: number; durationMs: number | null }>;
}

/** A recording seen across all of a host's studios (the dashboard's Recordings, Guests, Transcripts). */
export interface OwnedRecording extends RecordingSummary {
  studioId: string;
  studioName: string;
}

/**
 * Turning a stopped recording into downloadable files: deciding when it's ready to
 * process, queueing the job, and serving the results. The work itself is JobRunner's.
 */
export class ProcessingService {
  /** Set by the in-process JobRunner so new jobs start without waiting for the next poll. */
  onEnqueue: () => void = () => {};

  constructor(
    private db: Db,
    private storage: Storage,
    private onChange: (sessionId: string) => void = () => {},
    /** How long processing waits for a mask that is still uploading once everything else is in. */
    private maskGraceMs = MASK_GRACE_MS,
    private deferredGuestVideo = false,
  ) {}

  /**
   * Queue processing once the recording has stopped and every media track (sound, camera) is
   * fully uploaded. Called after Stop and after each track completes, so the last upload triggers it.
   *
   * Masks (background blur) never decide this. One still uploading only holds the start back
   * by MASK_GRACE_MS, since it usually lands a moment after its camera track and rendering
   * twice costs more than waiting; after that the files are made without it (that person's
   * blur is reported as not applied). When it does arrive, this is called again like for any
   * late track, and the files are made again with it.
   */
  async maybeEnqueue(recordingId: string, tx: Queryable): Promise<(() => void) | undefined> {
    // The caller holds the recording lock from the Stop or upload change.
    const [r] = await tx.query<{ status: string; session_id: string; tracks: number; open: number; open_masks: number; media_version: number; scheduled_media_version: number | null }>(
      `SELECT r.status, r.session_id, r.media_version, r.scheduled_media_version,
              (SELECT count(*)::int FROM tracks t WHERE t.recording_id = r.id AND t.kind <> 'mask') AS tracks,
              (SELECT count(*)::int FROM tracks t WHERE t.recording_id = r.id AND t.kind <> 'mask' AND t.status = 'recording') AS open,
              (SELECT count(*)::int FROM tracks t WHERE t.recording_id = r.id AND t.kind = 'mask' AND t.status = 'recording') AS open_masks
       FROM recordings r WHERE r.id = $1 AND r.deleted_at IS NULL AND r.raw_deleted_at IS NULL`,
      [recordingId],
    );
    if (r?.status !== "stopped" || r.tracks === 0 || r.open > 0) return;

    // The first time every media track finishes uploading.
    await tx.query("UPDATE recordings SET uploaded_at = now() WHERE id = $1 AND uploaded_at IS NULL", [recordingId]);
    const delayMs = r.open_masks > 0 ? this.maskGraceMs : 0;
    if (r.scheduled_media_version === r.media_version) {
      // A final mask can finish empty or interrupted. End the wait even when it added no media.
      if (delayMs === 0 && await this.endMaskWait(tx, recordingId)) return () => this.onEnqueue();
      return;
    }
    const notify = await this.enqueueIn(tx, recordingId, r.session_id, delayMs, true);
    await tx.query("UPDATE recordings SET scheduled_media_version = media_version WHERE id = $1", [recordingId]);
    return notify;
  }

  /**
   * Queue explicit host processing. If requested, a running job goes again to apply
   * the host's new settings. Returns false if retention marked the originals for deletion.
   */
  async enqueue(recordingId: string, opts: { rerunIfRunning?: boolean } = {}) {
    const notify = await this.db.transaction(async (tx) => {
      const [recording] = await tx.query<{ raw_deleted_at: Date | null; deleted_at: Date | null; session_id: string }>(
        "SELECT raw_deleted_at, deleted_at, session_id FROM recordings WHERE id = $1 FOR UPDATE", [recordingId],
      );
      if (!recording || recording.raw_deleted_at) return null;
      if (recording.deleted_at) return undefined;
      return this.enqueueIn(tx, recordingId, recording.session_id, 0, opts.rerunIfRunning ?? false, true);
    });
    notify?.();
    return notify !== null;
  }

  private async lockGuestVideoRecording(tx: Queryable, owner: User, studioId: string, recordingId: string) {
    if (owner.viewer || owner.apiKey || owner.id !== owner.accountId) {
      throw new ApiError(403, "forbidden", "Only the studio owner can manage guest videos");
    }
    // Raw purge and revision publication take this same lock.
    await tx.query("SELECT id FROM recordings WHERE id = $1 FOR UPDATE", [recordingId]);
    const [recording] = await tx.query<{
      revision: number; session_id: string; processed_at: Date | null; raw_deleted_at: Date | null; source_current: boolean;
      published_guest_video_recipe: PublishedGuestVideoRecipe | null;
    }>(
      `SELECT r.revision, r.session_id, r.processed_at, r.raw_deleted_at, r.published_guest_video_recipe,
              r.media_version = r.published_media_version AS source_current
       FROM recordings r JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id
       WHERE r.id = $1 AND st.id = $2 AND st.owner_id = $3 AND st.deleted_at IS NULL AND r.deleted_at IS NULL`,
      [recordingId, studioId, owner.accountId],
    );
    if (!recording) throw new ApiError(404, "recording_not_found", "Recording not found");
    return recording;
  }

  /** Register work against the host's published revision. */
  async enqueueDeferredGuestVideo(owner: User, studioId: string, recordingId: string, expectedRevision: number, guestId: string, retry = false) {
    const work = await this.db.transaction(async (tx) => {
      const recording = await this.lockGuestVideoRecording(tx, owner, studioId, recordingId);
      if (recording.raw_deleted_at) throw originalsRemoved();
      if (!recording.processed_at || recording.revision === 0 || recording.revision !== expectedRevision || !recording.source_current) {
        throw new ApiError(409, "revision_changed", "The requested recording revision is no longer available");
      }

      const publishedRecipe = recording.published_guest_video_recipe;
      if (!publishedRecipe) {
        throw new ApiError(409, "revision_recipe_unavailable", "Process this recording again to save the guest-video recipe");
      }
      const recipe = { ...publishedRecipe, selection: parseExportSelection(publishedRecipe.selection) };
      const key = [recordingId, expectedRevision, guestId];
      const [existing] = await tx.query<DeferredGuestVideoWork>(
        `SELECT expected_revision, guest_id, recipe, state FROM deferred_guest_video_work
         WHERE recording_id = $1 AND expected_revision = $2 AND guest_id = $3`,
        key,
      );
      if (existing) {
        if (existing.state !== "cancelled" && (!retry || existing.state !== "failed")) return existing;
        const [requeued] = await tx.query<DeferredGuestVideoWork>(
          `UPDATE deferred_guest_video_work SET state = 'queued', attempts = 0, locked_until = NULL, run_after = now()
           WHERE recording_id = $1 AND expected_revision = $2 AND guest_id = $3 AND state IN ('failed', 'cancelled')
             AND coalesce(locked_until, '-infinity') <= clock_timestamp()
           RETURNING expected_revision, guest_id, recipe, state`,
          key,
        );
        if (!requeued) throw new ApiError(409, "guest_video_stopping", "The previous guest video is still stopping. Try again shortly.");
        return requeued;
      }

      const [guest] = await tx.query(
        `SELECT 1 FROM tracks t JOIN participants p ON p.id = t.participant_id
         WHERE t.recording_id = $1 AND t.participant_id = $2 AND t.kind = 'video' AND p.role = 'guest' LIMIT 1`,
        [recordingId, guestId],
      );
      if (!guest || (recipe.selection.mode === "combined-first" && !recipe.deferredGuestIds?.includes(guestId))) {
        throw new ApiError(404, "guest_video_not_found", "Guest video not found");
      }

      const [work] = await tx.query<DeferredGuestVideoWork>(
        `INSERT INTO deferred_guest_video_work (recording_id, expected_revision, guest_id, recipe)
         VALUES ($1, $2, $3, $4) RETURNING expected_revision, guest_id, recipe, state`,
        [...key, recipe],
      );
      return work!;
    });
    if (work.state === "queued") this.onEnqueue();
    return work;
  }

  async manageDeferredGuestVideo(
    owner: User, studioId: string, recordingId: string, revision: number, guestId: string, action: DeferredGuestVideoAction,
  ) {
    const sessionId = await this.db.transaction(async (tx) => {
      const recording = await this.lockGuestVideoRecording(tx, owner, studioId, recordingId);
      if (recording.revision !== revision) throw new ApiError(409, "revision_changed", "The requested recording revision is no longer available");
      const recipe = recording.published_guest_video_recipe;
      if (recipe?.selection?.mode !== "combined-first" || !recipe.deferredGuestIds?.includes(guestId)) {
        throw new ApiError(409, "guest_video_not_deferred", "This video is not part of a combined-first export");
      }

      const key = [recordingId, revision, guestId];
      if (action.action === "cancel") {
        // Revoke publication immediately. Raw retention still honors the old lease until cleanup.
        const [cancelled] = await tx.query(
          `UPDATE deferred_guest_video_work SET state = 'cancelled'
           WHERE recording_id = $1 AND expected_revision = $2 AND guest_id = $3
             AND state IN ('queued', 'running', 'cancelled') RETURNING guest_id`, key,
        );
        if (!cancelled) throw new ApiError(409, "guest_video_not_processing", "This guest video is no longer being made");
      } else {
        // Only remove the file the host selected. A delayed request must never remove its replacement.
        const [removed] = await tx.query<{ storage_key: string }>(
          `DELETE FROM outputs o WHERE o.recording_id = $1 AND o.participant_id = $3 AND o.id = $4 AND o.kind = 'video'
             AND EXISTS (SELECT 1 FROM deferred_guest_video_work WHERE recording_id = $1
                         AND expected_revision = $2 AND guest_id = $3 AND state = 'done')
           RETURNING o.storage_key`, [...key, action.outputId],
        );
        if (!removed) throw new ApiError(409, "guest_video_changed", "This guest video has changed. Refresh and try again.");
        await tx.query("INSERT INTO deferred_guest_video_cleanup (storage_key, recording_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [removed.storage_key, recordingId]);
        await tx.query("DELETE FROM deferred_guest_video_work WHERE recording_id = $1 AND expected_revision = $2 AND guest_id = $3", key);
      }
      return recording.session_id;
    });
    this.onChange(sessionId);
    this.onEnqueue();
  }

  private async endMaskWait(tx: Queryable, recordingId: string) {
    const rows = await tx.query(
      `UPDATE jobs SET run_after = now() WHERE recording_id = $1 AND type = 'process_recording'
         AND status = 'queued' AND attempts = 0 AND run_after > now() RETURNING id`,
      [recordingId],
    );
    return rows.length > 0;
  }

  private async enqueueIn(tx: Queryable, recordingId: string, sessionId: string, delayMs: number, rerunIfRunning: boolean, explicit = false) {
    const inserted = await tx.query(
      `INSERT INTO jobs (id, type, recording_id, run_after) VALUES ($1, 'process_recording', $2, now() + make_interval(secs => $3))
       ON CONFLICT (recording_id, type) WHERE status IN ('queued', 'running') DO NOTHING RETURNING id`,
      [newId("job"), recordingId, delayMs / 1000],
    );
    if (this.deferredGuestVideo) {
      // Automatic revisions inherit the published selection. Full exports read live render settings.
      await tx.query(
        `UPDATE recordings r SET queued_export_recipe = CASE WHEN (
           CASE WHEN NOT $2 AND r.revision > 0 THEN r.published_guest_video_recipe->'selection'
                ELSE st.settings->'exportSelection' END
         )->>'mode' = 'combined-first' THEN jsonb_build_object(
           'settings', CASE WHEN NOT $2 AND r.revision > 0 THEN st.settings || jsonb_build_object(
             'exportSelection', r.published_guest_video_recipe->'selection'
           ) ELSE st.settings END,
           'applyFilters', r.apply_filters
         ) END
         FROM sessions s JOIN studios st ON st.id = s.studio_id
         WHERE r.id = $1 AND r.session_id = s.id AND ($2 OR r.queued_export_recipe IS NULL)
           AND ($3 OR EXISTS (SELECT 1 FROM jobs WHERE recording_id = r.id AND type = 'process_recording' AND status = 'queued'))`,
        [recordingId, explicit, inserted.length > 0 || rerunIfRunning],
      );
    }
    if (inserted.length === 0) {
      if (delayMs === 0) await this.endMaskWait(tx, recordingId);
      if (rerunIfRunning) {
        await tx.query(
          `UPDATE recordings SET rerun_requested = true WHERE id = $1 AND EXISTS (
             SELECT 1 FROM jobs WHERE recording_id = $1 AND type = 'process_recording' AND status = 'running')`,
          [recordingId],
        );
      }
      return () => { if (delayMs === 0) this.onEnqueue(); };
    }
    await tx.query("UPDATE recordings SET processing = 'queued', processing_error = NULL WHERE id = $1", [recordingId]);
    return () => {
      this.onChange(sessionId);
      if (delayMs === 0) this.onEnqueue();
      else setTimeout(() => this.onEnqueue(), delayMs + 100).unref?.();
    };
  }

  /** Host presses "Process now": go ahead without the tracks that never finished uploading. */
  async processNow(owner: User, studioId: string, recordingId: string, opts: { filters?: boolean } = {}) {
    const rec = await this.ownedRecording(owner, studioId, recordingId);
    if (rec.status !== "stopped") throw new ApiError(409, "still_recording", "Stop the recording first");
    if (rec.raw_deleted_at) throw originalsRemoved();
    if (opts.filters !== undefined) {
      const [changed] = await this.db.query<{ session_id: string }>(
        "UPDATE recordings SET apply_filters = $2 WHERE id = $1 AND apply_filters <> $2 RETURNING session_id",
        [recordingId, opts.filters],
      );
      if (changed) this.onChange(changed.session_id);
    }
    // A run already under way read the old choice when it started, so it goes again after.
    if (!(await this.enqueue(recordingId, { rerunIfRunning: opts.filters !== undefined }))) throw originalsRemoved();
  }

  /**
   * Host stops the making of a recording's files or transcript. A job still waiting is ended
   * here; one a worker is on is flagged, and the worker kills what it is running within a few
   * seconds. The uploads are untouched: it can be processed again whenever.
   */
  async cancelProcessing(owner: User, studioId: string, recordingId: string) {
    await this.ownedRecording(owner, studioId, recordingId);
    const { stopped, sessionId } = await this.db.transaction(async (tx) => {
      const [rec] = await tx.query<{ session_id: string }>("SELECT session_id FROM recordings WHERE id = $1 FOR UPDATE", [recordingId]);
      const waiting = await tx.query<{ type: string }>(
        `UPDATE jobs SET status = 'failed', finished_at = now(), locked_until = NULL, error = 'cancelled'
         WHERE recording_id = $1 AND type IN ('process_recording', 'transcribe_recording')
           AND (status = 'queued' OR (status = 'running' AND locked_until < now())) RETURNING type`,
        [recordingId],
      );
      const running = await tx.query<{ type: string }>(
        `UPDATE jobs SET cancel_requested = true
         WHERE recording_id = $1 AND type IN ('process_recording', 'transcribe_recording') AND status = 'running' RETURNING type`,
        [recordingId],
      );
      if (waiting.some((j) => j.type === "process_recording")) {
        await tx.query("UPDATE recordings SET processing = 'failed', processing_error = $2, rerun_requested = false, progress = NULL WHERE id = $1", [recordingId, PROCESSING_STOPPED_TEXT]);
      }
      if (waiting.some((j) => j.type === "transcribe_recording")) await tx.query("UPDATE recordings SET transcript = 'failed' WHERE id = $1", [recordingId]);
      // A run that is going must not start another when it ends.
      if (running.length > 0) await tx.query("UPDATE recordings SET rerun_requested = false WHERE id = $1", [recordingId]);
      return { stopped: waiting.length + running.length, sessionId: rec!.session_id };
    });
    if (stopped === 0) throw new ApiError(409, "not_processing", "Nothing is being made for this recording right now");
    this.onChange(sessionId);
  }

  /**
   * Host deletes a recording: it leaves the list at once, its chunks and files are removed
   * from storage by a purge job. Refused while it is still recording or a worker is on it.
   */
  async deleteRecording(owner: User, studioId: string, recordingId: string) {
    await this.ownedRecording(owner, studioId, recordingId);
    const sessionId = await this.db.transaction((tx) => deleteRecordingIn(tx, recordingId));
    this.onChange(sessionId);
    this.onEnqueue();
  }

  async listForStudio(owner: User, studioId: string): Promise<RecordingSummary[]> {
    const rows = await this.summaries(owner, { studioId, limit: 100 });
    return rows.map(({ studioId: _studio, studioName: _name, ...r }) => r);
  }

  /** The host's recordings across all their studios (or one), newest first. Read-only. */
  async listForOwner(owner: User, opts: { studioId?: string; limit?: number } = {}): Promise<OwnedRecording[]> {
    return this.summaries(owner, { studioId: opts.studioId, limit: Math.max(1, Math.min(opts.limit ?? 200, 500)) });
  }

  /** One of the host's recordings, from any of their studios; 404 for anyone else's. */
  async getForOwner(owner: User, recordingId: string): Promise<OwnedRecording> {
    const [r] = await this.summaries(owner, { recordingId, limit: 1 });
    if (!r) throw new ApiError(404, "recording_not_found", "Recording not found");
    return r;
  }

  private async summaries(owner: User, filter: { studioId?: string; recordingId?: string; limit: number }): Promise<OwnedRecording[]> {
    const rows = await this.db.query<{
      id: string;
      studio_id: string;
      studio_name: string;
      number: number | null;
      raw_deleted_at: Date | null;
      keep_until: Date | null;
      session_id: string;
      status: "recording" | "stopped";
      processing: ProcessingStatus;
      processing_error: string | null;
      skipped_tracks: RecordingSummary["skippedTracks"];
      revision: number;
      transcript: RecordingSummary["transcript"];
      notes: RecordingSummary["notes"];
      notes_error: string | null;
      started_at: number;
      stopped_at: number | null;
      uploaded_at: Date | null;
      processing_started_at: Date | null;
      processed_at: Date | null;
      transcribed_at: Date | null;
      progress: RecordingProgress | null;
      tracks: number;
      incomplete: number;
      bytes: number;
      apply_filters: boolean;
      has_filters: boolean;
      filters_failed: RecordingSummary["filtersFailed"];
      published_guest_video_recipe: PublishedGuestVideoRecipe | null;
      source_current: boolean;
    }>(
      `SELECT r.id, st.id AS studio_id, st.name AS studio_name, r.number, r.raw_deleted_at, r.keep_until, r.session_id, r.status, r.processing, r.processing_error, r.skipped_tracks, r.revision, r.transcript, r.notes, r.notes_error, r.started_at, r.stopped_at,
              r.uploaded_at, r.processing_started_at, r.processed_at, r.transcribed_at, r.progress,
              (SELECT count(*)::int FROM tracks t WHERE t.recording_id = r.id AND t.kind <> 'mask') AS tracks,
              (SELECT count(*)::int FROM tracks t WHERE t.recording_id = r.id AND t.kind <> 'mask' AND t.status = 'recording') AS incomplete,
              r.apply_filters, r.filters_failed, r.published_guest_video_recipe,
              r.media_version = r.published_media_version AS source_current, (EXISTS (SELECT 1 FROM tracks t WHERE t.recording_id = r.id AND t.filters IS NOT NULL)
                OR EXISTS (SELECT 1 FROM filter_changes f WHERE f.recording_id = r.id AND f.filters IS NOT NULL)) AS has_filters,
              ${RECORDING_BYTES} AS bytes
       FROM recordings r
       JOIN sessions s ON s.id = r.session_id
       JOIN studios st ON st.id = s.studio_id
       WHERE st.owner_id = $1 AND st.deleted_at IS NULL AND r.deleted_at IS NULL
         AND ($2::text IS NULL OR st.id = $2) AND ($3::text IS NULL OR r.id = $3)
       ORDER BY r.started_at DESC, r.number DESC
       LIMIT $4`,
      [owner.accountId, filter.studioId ?? null, filter.recordingId ?? null, filter.limit],
    );
    if (rows.length === 0) return [];
    const outputs = await this.db.query<{
      id: string;
      recording_id: string;
      participant_id: string | null;
      kind: RecordingSummary["outputs"][number]["kind"];
      file_name: string;
      bytes: number;
      duration_ms: number | null;
    }>(
      `SELECT o.id, o.recording_id, o.participant_id, o.kind, o.file_name, o.bytes, o.duration_ms
       FROM outputs o LEFT JOIN participants p ON p.id = o.participant_id
       WHERE o.recording_id = ANY($1::text[])
       ORDER BY (o.kind = 'combined') DESC, (o.kind IN ('transcript', 'notes')), p.created_at, o.kind, ${ORIGINAL_LAST}, o.file_name`,
      [rows.map((r) => r.id)],
    );
    const people = await this.db.query<{
      recording_id: string;
      participant_id: string;
      display_name: string;
      role: "host" | "guest";
      tracks: number;
      complete: number;
      missing: number;
      bytes: number;
    }>(
      `SELECT t.recording_id, p.id AS participant_id, p.display_name, p.role,
              count(DISTINCT t.id)::int AS tracks,
              count(DISTINCT t.id) FILTER (WHERE t.status <> 'recording' AND coalesce(cardinality(t.missing_seqs), 0) = 0)::int AS complete,
              count(DISTINCT t.id) FILTER (WHERE coalesce(cardinality(t.missing_seqs), 0) > 0)::int AS missing,
              coalesce(sum(c.bytes), 0)::bigint AS bytes
       FROM tracks t JOIN participants p ON p.id = t.participant_id LEFT JOIN chunks c ON c.track_id = t.id
       WHERE t.recording_id = ANY($1::text[]) AND t.kind <> 'mask'
       GROUP BY t.recording_id, p.id, p.display_name, p.role, p.created_at
       ORDER BY (p.role = 'host') DESC, p.created_at`,
      [rows.map((r) => r.id)],
    );
    const deferredIds = this.deferredGuestVideo && owner.id === owner.accountId && !owner.viewer && !owner.apiKey
      ? rows.filter((r) => r.published_guest_video_recipe?.selection?.mode === "combined-first" &&
          r.published_guest_video_recipe.deferredGuestIds?.length).map((r) => r.id)
      : [];
    const deferredWork = deferredIds.length ? await this.db.query<{
      recording_id: string; expected_revision: number; guest_id: string; state: DeferredGuestVideoWork["state"]; stopping: boolean | null;
    }>(
      `SELECT recording_id, expected_revision, guest_id, state,
              state = 'cancelled' AND locked_until > clock_timestamp() AS stopping
       FROM deferred_guest_video_work WHERE recording_id = ANY($1::text[])`,
      [deferredIds],
    ) : [];
    return rows.map((r) => ({
      id: r.id,
      studioId: r.studio_id,
      studioName: r.studio_name,
      number: r.number ?? 0,
      rawDeleted: r.raw_deleted_at !== null,
      keepUntil: r.keep_until?.getTime() ?? null,
      hasFilters: r.has_filters,
      applyFilters: r.apply_filters,
      filtersFailed: r.filters_failed,
      people: people
        .filter((p) => p.recording_id === r.id)
        .map((p) => ({
          participantId: p.participant_id,
          name: p.display_name,
          role: p.role,
          tracks: p.tracks,
          completeTracks: p.complete,
          ...(p.missing > 0 ? { missingTracks: p.missing } : {}),
          bytes: p.bytes,
        })),
      sessionId: r.session_id,
      status: r.status,
      processing: r.processing,
      processingError: r.processing_error,
      skippedTracks: r.skipped_tracks,
      revision: r.revision,
      ...(deferredIds.includes(r.id) && {
        guestVideoSourceCurrent: r.source_current,
        deferredGuestVideos: people
          .filter((p) => p.recording_id === r.id && r.published_guest_video_recipe!.deferredGuestIds!.includes(p.participant_id))
          .map((p): DeferredGuestVideoSummary => {
            const output = outputs.find((o) => o.recording_id === r.id && o.participant_id === p.participant_id && o.kind === "video");
            const work = deferredWork.find((w) => w.recording_id === r.id && w.expected_revision === r.revision && w.guest_id === p.participant_id);
            return {
              guestId: p.participant_id, name: p.display_name,
              state: output ? "ready" : work?.stopping ? "stopping" : work?.state === "done" ? "stale" : work?.state ?? "available",
              ...(output && { outputId: output.id }),
            };
          }),
      }),
      transcript: r.transcript,
      notes: r.notes,
      notesError: r.notes_error,
      startedAt: r.started_at,
      stoppedAt: r.stopped_at,
      uploadedAt: ms(r.uploaded_at),
      processingStartedAt: ms(r.processing_started_at),
      processedAt: ms(r.processed_at),
      transcribedAt: ms(r.transcribed_at),
      progress: r.progress,
      tracks: r.tracks,
      incompleteTracks: r.incomplete,
      bytes: r.bytes,
      outputs: outputs
        .filter((o) => o.recording_id === r.id)
        .map((o) => ({ id: o.id, kind: o.kind, fileName: o.file_name, bytes: o.bytes, durationMs: o.duration_ms })),
    }));
  }

  /**
   * Everything a processed recording produced, for one zip: file names, sizes and storage
   * keys, plus a name for the zip ("My Podcast - 2026-10-30 19.59 UTC.zip").
   */
  /**
   * Who agreed to be recorded in this recording, when, and to which text (with its SHA-256), as a
   * plain-text file the host can keep with the recording (an ethics board asks for exactly this).
   */
  async consentRecord(owner: User, studioId: string, recordingId: string, db: Queryable = this.db) {
    const [rec] = await db.query<{ number: number | null; started_at: number; stopped_at: number | null; studio_name: string; host: string }>(
      `SELECT r.number, r.started_at, r.stopped_at, st.name AS studio_name, u.name AS host FROM recordings r
       JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id JOIN users u ON u.id = st.owner_id
       WHERE r.id = $1 AND st.id = $2 AND st.owner_id = $3 AND st.deleted_at IS NULL AND r.deleted_at IS NULL`,
      [recordingId, studioId, owner.accountId],
    );
    if (!rec) throw new ApiError(404, "recording_not_found", "Recording not found");
    // Everyone recorded in this recording.
    const people = await db.query<{ display_name: string; role: "host" | "guest"; consented_at: Date | null; consent_hash: string | null; text: string | null }>(
      `SELECT p.display_name, p.role, p.consented_at, p.consent_hash, c.text
       FROM participants p LEFT JOIN consent_texts c ON c.hash = p.consent_hash
       WHERE EXISTS (SELECT 1 FROM tracks t WHERE t.recording_id = $1 AND t.participant_id = p.id AND t.kind <> 'mask')
       ORDER BY (p.role = 'host') DESC, p.created_at`,
      [recordingId],
    );
    const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`; // to the second
    const lines = [
      `Consent record: ${rec.studio_name}, Recording ${rec.number ?? "?"}`,
      `Recorded ${iso(rec.started_at)} to ${rec.stopped_at ? iso(rec.stopped_at) : "(still recording)"} (UTC)`,
      `Host: ${rec.host}`,
      "",
    ];
    const texts = new Map<string, string>();
    for (const p of people) {
      if (p.role === "host") {
        lines.push(`${p.display_name} (host): runs the recording.`);
      } else if (p.consent_hash && p.text !== null) {
        texts.set(p.consent_hash, p.text);
        lines.push(`${p.display_name} (guest): agreed ${iso(new Date(p.consented_at!).getTime())}, to text SHA-256 ${p.consent_hash}`);
      } else {
        // Joined before consent texts were kept: the checkbox was required, the text wasn't stored.
        lines.push(`${p.display_name} (guest): agreed ${p.consented_at ? iso(new Date(p.consented_at).getTime()) : "(time not recorded)"}, to the default text of the time (not kept)`);
      }
    }
    for (const [hash, text] of texts) lines.push("", `Text SHA-256 ${hash}:`, text);
    const body = `${lines.join("\n")}\n`;
    return { fileName: `Consent record - Recording ${rec.number ?? "?"}.txt`, body };
  }

  async zipContents(owner: User, studioId: string, recordingId: string) {
    return this.db.transaction((tx) => this.readZipContents(tx, owner, studioId, recordingId));
  }

  async leaseZip(owner: User, studioId: string, recordingId: string, headOnly = false) {
    const leaseId = randomUUID();
    const { lease, ...archive } = await this.db.transaction(async (tx) => {
      // The recording lock orders this snapshot and its pins with publication.
      const contents = await this.readZipContents(tx, owner, studioId, recordingId);
      const timelines = await new TimelineExports(tx).all(owner, studioId, recordingId);
      if (headOnly || !contents.files.length) return { ...contents, timelines, lease: null };
      const keys = [...new Set(contents.files.map((file) => file.key))];
      const [deadline] = await tx.query<{ at: string }>(
        "SELECT (clock_timestamp() + make_interval(secs => $1))::text AS at", [ZIP_MAX_MS / 1000],
      );
      await tx.query(
        `INSERT INTO zip_download_leases (lease_id, storage_key, expires_at)
         SELECT $1::text, key, statement_timestamp() + make_interval(secs => $3)
         FROM unnest($2::text[]) AS key`,
        [leaseId, keys, ZIP_IDLE_MS / 1000],
      );
      return { ...contents, timelines, lease: { keys: keys.length, deadline: deadline!.at } };
    });
    return {
      ...archive,
      renew: async (idleRemainingMs: number) => {
        if (!lease) return true;
        if (idleRemainingMs <= 0) return false;
        const updated = await this.db.query(
          `UPDATE zip_download_leases
           SET expires_at = LEAST($2::timestamptz, statement_timestamp() + make_interval(secs => $3))
           WHERE lease_id = $1 AND expires_at > clock_timestamp()
           RETURNING storage_key`,
          [leaseId, lease.deadline, idleRemainingMs / 1000],
        );
        return updated.length === lease.keys;
      },
      release: async () => {
        // An interrupted process or failed release is covered by the expiry.
        if (lease) await this.db.query("DELETE FROM zip_download_leases WHERE lease_id = $1", [leaseId])
          .catch((err) => console.error("[zip] could not release download lease:", String(err)));
      },
    };
  }

  private async readZipContents(tx: Queryable, owner: User, studioId: string, recordingId: string) {
    const [rec] = await tx.query<{
      processing: ProcessingStatus; started_at: number; studio_name: string; number: number | null;
      revision: number; processed_at: Date | null; skipped_tracks: RecordingSummary["skippedTracks"];
      published_guest_video_recipe: PublishedGuestVideoRecipe | null;
    }>(
      `SELECT r.processing, r.started_at, st.name AS studio_name, r.number, r.revision, r.processed_at, r.skipped_tracks,
              r.published_guest_video_recipe FROM recordings r
       JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id
       WHERE r.id = $1 AND st.id = $2 AND st.owner_id = $3 AND st.deleted_at IS NULL AND r.deleted_at IS NULL
       FOR SHARE OF r`,
      [recordingId, studioId, owner.accountId],
    );
    if (!rec) throw new ApiError(404, "recording_not_found", "Recording not found");
    if (rec.processing !== "ready") throw new ApiError(409, "not_ready", "This recording hasn't been processed yet");
    const files = await tx.query<{
      file_name: string; bytes: number; storage_key: string; created_at: Date; kind: string; participant_id: string | null;
    }>(
      `SELECT o.file_name, o.bytes, o.storage_key, o.created_at, o.kind, o.participant_id
       FROM outputs o LEFT JOIN participants p ON p.id = o.participant_id
       WHERE o.recording_id = $1
       ORDER BY (o.kind = 'combined') DESC, (o.kind IN ('transcript', 'notes')), p.created_at, o.kind, ${ORIGINAL_LAST}, o.file_name`,
      [recordingId],
    );
    // Who is in these files, and whose recording isn't: still on its way (the files were made
    // before their upload finished) or unreadable. Someone downloading before a guest comes
    // back gets a zip that says so, and the next set of files has the next revision number.
    const included = await tx.query<{ display_name: string }>(
      `SELECT p.display_name FROM participants p
       WHERE EXISTS (SELECT 1 FROM outputs o WHERE o.recording_id = $1 AND o.participant_id = p.id)
       ORDER BY p.created_at`,
      [recordingId],
    );
    const waiting = await tx.query<{ display_name: string; kind: "audio" | "video" | "screen" }>(
      `SELECT DISTINCT p.display_name, t.kind FROM tracks t JOIN participants p ON p.id = t.participant_id
       WHERE t.recording_id = $1 AND t.kind <> 'mask' AND t.status <> 'complete'
       ORDER BY p.display_name, t.kind`,
      [recordingId],
    );
    const gaps = await tx.query<{ display_name: string; kind: "audio" | "video" | "screen" }>(
      `SELECT DISTINCT p.display_name, t.kind FROM tracks t JOIN participants p ON p.id = t.participant_id
       WHERE t.recording_id = $1 AND t.kind <> 'mask' AND coalesce(cardinality(t.missing_seqs), 0) > 0
       ORDER BY p.display_name, t.kind`, [recordingId],
    );
    const missing = [
      ...waiting.map((w) => ({ name: w.display_name, kind: w.kind, why: "its upload hasn't finished" })),
      ...gaps.map((g) => ({ name: g.display_name, kind: g.kind, why: "one or more recorded chunks are missing" })),
      ...rec.skipped_tracks.map((k) => ({ name: k.name, kind: k.kind, why: "it couldn't be read" })),
    ];
    const recipe = rec.published_guest_video_recipe;
    const videoIds = new Set(files.filter((file) => file.kind === "video").map((file) => file.participant_id));
    const omittedGuests = recipe?.selection?.mode === "combined-first"
      ? (recipe.deferredGuestIds ?? []).filter((id) => !videoIds.has(id))
      : [];
    const omitted = omittedGuests.length ? await tx.query<{ display_name: string }>(
      "SELECT display_name FROM participants WHERE id = ANY($1::text[]) ORDER BY created_at, id",
      [omittedGuests],
    ) : [];
    const revision = Math.max(1, rec.revision);
    const started = new Date(rec.started_at).toISOString(); // 2026-10-30T19:59:…Z
    const who = [...new Set(missing.map((m) => m.name))];
    const label = who.length === 0 ? "" : ` - missing ${who.length <= 2 ? who.join(" and ") : `${who.length} people`}`;
    const title = `${rec.studio_name}${rec.number ? `, Recording ${rec.number}` : ""}`;
    const about = [
      `About these files: ${title}`,
      `Revision ${revision}${rec.processed_at ? `, made ${new Date(rec.processed_at).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}`,
      "",
      `In these files: ${included.length ? included.map((p) => p.display_name).join(", ") : "nobody's own files"}`,
      ...(!missing.length && !omitted.length ? ["Missing from these files: nothing. Every recording that was made is in them."] : []),
      ...(missing.length ? ["Missing from these files:", ...missing.map((m) => `- ${m.name}'s ${m.kind}: ${m.why}`)] : []),
      ...(omitted.length ? [`Separate guest videos omitted for ${omitted.map((p) => p.display_name).join(", ")}.`] : []),
      ...(waiting.length ? ["", "When a missing recording arrives, the files are made again and get the next revision number."] : []),
      "",
      "A revision is one set of finished files. They are made again, with the next number, when a late upload arrives or the recording is processed again: a higher number is newer.",
      "",
    ].join("\n");
    return {
      fileName: `${rec.studio_name} - ${started.slice(0, 10)} ${started.slice(11, 13)}.${started.slice(14, 16)} UTC - r${revision}${label}.zip`,
      files: files.map((f) => ({ name: f.file_name, size: f.bytes, key: f.storage_key, lastModified: new Date(f.created_at) })),
      about: { fileName: "About these files.txt", body: about, missing: missing.length > 0 },
      consent: await this.consentRecord(owner, studioId, recordingId, tx),
    };
  }

  /** Signed, short-lived storage URL that downloads the file under its friendly name. */
  async downloadUrl(owner: User, studioId: string, recordingId: string, outputId: string) {
    await this.ownedRecording(owner, studioId, recordingId);
    const [o] = await this.db.query<{ storage_key: string; file_name: string; content_type: string }>(
      "SELECT storage_key, file_name, content_type FROM outputs WHERE id = $1 AND recording_id = $2",
      [outputId, recordingId],
    );
    if (!o) throw new ApiError(404, "output_not_found", "File not found");
    return this.storage.presignGet(o.storage_key, { fileName: o.file_name, contentType: o.content_type });
  }

  /**
   * A participant's own files from their session, for the end screen: only theirs (never the
   * combined video or anyone else's), only when the studio allows it, as links valid for an hour.
   */
  async ownRecordings(p: Participant, promoUrl: string | null): Promise<OwnRecordings> {
    const [studio] = await this.db.query<{ settings: unknown }>(
      "SELECT st.settings FROM sessions s JOIN studios st ON st.id = s.studio_id WHERE s.id = $1 AND st.deleted_at IS NULL",
      [p.sessionId],
    );
    const downloads = !!studio && studioSettings.parse(studio.settings).guestDownloads;
    if (!downloads) return { downloads: false, recordings: [], promoUrl };
    const recordings = await this.db.query<{ id: string; number: number; processing: OwnRecordings["recordings"][number]["processing"] }>(
      `SELECT r.id, r.number, r.processing FROM recordings r
       WHERE r.session_id = $1 AND r.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM tracks t WHERE t.recording_id = r.id AND t.participant_id = $2 AND t.kind <> 'mask')
       ORDER BY r.started_at`,
      [p.sessionId, p.id],
    );
    const out: OwnRecordings["recordings"] = [];
    for (const r of recordings) {
      const files =
        r.processing !== "ready"
          ? []
          : await this.db.query<{ kind: "audio" | "video" | "screen"; file_name: string; content_type: string; storage_key: string; bytes: string }>(
              `SELECT kind, file_name, content_type, storage_key, bytes FROM outputs
               WHERE recording_id = $1 AND participant_id = $2 AND kind IN ('audio', 'video', 'screen') ORDER BY kind, ${ORIGINAL_LAST.replace("o.", "")}`,
              [r.id, p.id],
            );
      out.push({
        number: r.number,
        processing: r.processing,
        files: await Promise.all(
          files.map(async (f) => ({
            kind: f.kind,
            fileName: f.file_name,
            bytes: Number(f.bytes),
            url: await this.storage.presignGet(f.storage_key, { fileName: f.file_name, contentType: f.content_type, ttlSeconds: 3600 }),
          })),
        ),
      });
    }
    return { downloads, recordings: out, promoUrl };
  }

  private async ownedRecording(owner: User, studioId: string, recordingId: string) {
    const [rec] = await this.db.query<{ status: string; raw_deleted_at: Date | null }>(
      `SELECT r.status, r.raw_deleted_at FROM recordings r
       JOIN sessions s ON s.id = r.session_id JOIN studios st ON st.id = s.studio_id
       WHERE r.id = $1 AND st.id = $2 AND st.owner_id = $3 AND st.deleted_at IS NULL AND r.deleted_at IS NULL`,
      [recordingId, studioId, owner.accountId],
    );
    if (!rec) throw new ApiError(404, "recording_not_found", "Recording not found");
    return rec;
  }
}

const ms = (d: Date | null) => (d ? new Date(d).getTime() : null);

/** ORDER BY term (outputs as o): a person's sound before noise removal ("… - audio (original).wav") after their cleaned file. */
const ORIGINAL_LAST = "(o.file_name LIKE '% - audio (original).%')";

/** Bytes a recording (alias r) takes in storage: its uploaded chunks (masks too: they take space) plus its processed files. */
export const RECORDING_BYTES = `(
  (SELECT coalesce(sum(c.bytes), 0) FROM chunks c JOIN tracks t ON t.id = c.track_id WHERE t.recording_id = r.id) +
  (SELECT coalesce(sum(o.bytes), 0) FROM outputs o WHERE o.recording_id = r.id)
)::bigint`;

export async function retireProcessingOutputs(tx: Queryable, recordingId: string, files: ReadonlyArray<{ storage_key: string }>) {
  if (!files.length) return;
  await tx.query(
    `INSERT INTO processing_output_cleanup (storage_key, recording_id)
     SELECT DISTINCT storage_key, $1::text FROM unnest($2::text[]) AS keys(storage_key)
     ON CONFLICT (storage_key) DO NOTHING`,
    [recordingId, files.map((file) => file.storage_key)],
  );
}

/**
 * Marks a recording deleted inside `tx` and queues the purge of its files; returns its session.
 * The rows that name stored objects (chunks, outputs) go now, so usage drops at once; the
 * recording's and tracks' rows stay so late uploads get 410 Gone (see migration 4).
 */
export async function deleteRecordingIn(tx: Queryable, recordingId: string): Promise<string> {
  const [rec] = await tx.query<{ session_id: string; status: string; deleted_at: Date | null }>(
    "SELECT session_id, status, deleted_at FROM recordings WHERE id = $1 FOR UPDATE",
    [recordingId],
  );
  if (!rec) throw new ApiError(404, "recording_not_found", "Recording not found");
  if (rec.deleted_at) return rec.session_id;
  if (rec.status === "recording") throw new ApiError(409, "still_recording", "Stop the recording before deleting it");

  // What the host wrote about it goes with it, and the clips cut from it.
  await tx.query("DELETE FROM markers WHERE recording_id = $1", [recordingId]);
  await tx.query("DELETE FROM filter_changes WHERE recording_id = $1", [recordingId]);
  await tx.query("DELETE FROM clips WHERE recording_id = $1", [recordingId]);
  await tx.query("DELETE FROM comments WHERE recording_id = $1", [recordingId]);
  // Drop work not started yet. A job a worker claimed meanwhile is 'running' when this
  // re-checks the row, so it survives this and the check below refuses.
  await tx.query(
    `DELETE FROM jobs WHERE recording_id = $1 AND type <> 'purge_recording'
       AND (status IN ('queued', 'done', 'failed') OR (status = 'running' AND locked_until < now()))`,
    [recordingId],
  );
  const [busy] = await tx.query("SELECT 1 FROM jobs WHERE recording_id = $1 AND status = 'running' AND type <> 'purge_recording'", [
    recordingId,
  ]);
  if (busy) {
    throw new ApiError(409, "processing_busy", "This recording is being processed right now. Delete it once that finishes.");
  }

  await tx.query("DELETE FROM chunks WHERE track_id IN (SELECT id FROM tracks WHERE recording_id = $1)", [recordingId]);
  await tx.query("DELETE FROM outputs WHERE recording_id = $1", [recordingId]);
  await tx.query("UPDATE recordings SET deleted_at = now() WHERE id = $1", [recordingId]);
  // Nothing of theirs left to send: their address and link go too.
  await tx.query(
    `DELETE FROM recap_requests q WHERE q.session_id = $1 AND NOT EXISTS (
       SELECT 1 FROM tracks t JOIN recordings r ON r.id = t.recording_id
       WHERE t.participant_id = q.participant_id AND t.kind <> 'mask' AND r.deleted_at IS NULL)`,
    [rec.session_id],
  );
  await tx.query(
    `INSERT INTO jobs (id, type, recording_id) VALUES ($1, 'purge_recording', $2)
     ON CONFLICT (recording_id, type) WHERE status IN ('queued', 'running') DO NOTHING`,
    [newId("job"), recordingId],
  );
  return rec.session_id;
}
