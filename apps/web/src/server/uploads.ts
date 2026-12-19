import {
  chunkStorageKey,
  hasFileFilters,
  type TrackFilters,
  type commitChunkBody,
  type completeTrackBody,
  createTrackBody,
  type UploadUrlResponse,
  type uploadUrlBody,
} from "@tapry/shared";
import type { z } from "zod";
import type { Db } from "./db";
import { ApiError } from "./errors";
import { newId } from "./ids";
import type { Participant } from "./live";
import type { ScheduleProcessing } from "./processing";
import type { Storage } from "./storage";

interface TrackRow {
  id: string;
  session_id: string;
  recording_id: string;
  participant_id: string;
  kind: "audio" | "video" | "screen" | "mask";
  mime_type: string;
  status: "recording" | "complete" | "interrupted";
  last_seq: number | null;
  missing_seqs: number[] | null;
  missing_count?: number;
}

export interface TrackCompletion {
  trackId: string;
  status: "complete" | "interrupted";
  lastSeq: number;
  missingSeqs: number[];
  /** Present for legacy tracks whose stored list exceeds the response limit. */
  missingCount?: number;
}

/**
 * Server side of the chunk upload protocol (docs/decisions/0001-one-object-per-chunk.md).
 * Every method is idempotent: clients retry until they get a 2xx, so a repeated
 * call after a lost response must succeed with the same result.
 */
/** Slack for client clock-offset error when judging whether a track began before Stop. */
const LATE_TRACK_SLACK_MS = 10_000;
/**
 * How long after Stop a recording still takes uploads: a guest who was offline can come back
 * days later, but not weeks, when their token could otherwise add a track to a long-finished
 * recording. Chunks still on a device after this stay there (the queue keeps trying).
 */
export const UPLOAD_GRACE_DAYS = 7;
const UPLOAD_GRACE_MS = UPLOAD_GRACE_DAYS * 86_400_000;
/** Tracks one person may register in one recording: a restart or rejoin adds a few, never dozens. */
export const MAX_TRACKS_PER_PERSON = 50;
/**
 * Bytes one person may upload per second of recording (plus ten minutes' worth): 48 Mbit/s,
 * twice what 4K video with audio takes (24 Mbit/s), six times Full HD. Stops a guest filling the disk.
 */
export const BYTES_PER_SECOND_CAP = 6 * 1024 * 1024;
const QUOTA_SLACK_S = 600;
/** The most a "complete" may say was recorded beyond the last committed chunk (missing seqs are listed one by one). */
const MAX_SEQ_GAP = 10_000;
/** At four seconds per chunk this accommodates over eleven hours per track. */
export const MAX_COMPLETION_SEQ = 10_000;

export interface UploadServiceOptions {
  now?: () => number;
  bytesPerSecondCap?: number;
}

export class UploadService {
  private now: () => number;
  private bytesPerSecond: number;

  constructor(
    private db: Db,
    private storage: Storage,
    /** Called when upload progress in a session changed (drives the host's progress view). */
    private onProgress: (sessionId: string) => void = () => {},
    private scheduleProcessing: ScheduleProcessing = async () => undefined,
    opts: UploadServiceOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.bytesPerSecond = opts.bytesPerSecondCap ?? BYTES_PER_SECOND_CAP;
  }

  /**
   * Register a camera or mic track. Clients pick the id and start recording locally
   * before calling this, so a guest who is offline when Record is pressed still records;
   * they register (and upload) once they're back, possibly after Stop.
   */
  async createTrack(p: Participant, body: z.infer<typeof createTrackBody>) {
    const [recording] = await this.db.query<{ status: string; started_at: number; stopped_at: number | null; deleted_at: Date | null; raw_deleted_at: Date | null; mine: number }>(
      `SELECT status, started_at, stopped_at, deleted_at, raw_deleted_at,
              (SELECT count(*)::int FROM tracks t WHERE t.recording_id = r.id AND t.participant_id = $3) AS mine
       FROM recordings r WHERE id = $1 AND session_id = $2`,
      [body.recordingId, p.sessionId, p.id],
    );
    if (!recording) throw new ApiError(404, "recording_not_found", "Recording not found");
    // A producer is in the call, never in the recording.
    if (p.producer) throw new ApiError(409, "not_recorded", "A producer isn't recorded");
    checkRemoved(recording);
    this.checkOpen(recording);
    // A track began while the recording ran: not before Record (clock error aside), not after Stop.
    const startedBeforeStop =
      recording.status === "recording" ||
      (recording.stopped_at !== null && body.startedAt <= recording.stopped_at + LATE_TRACK_SLACK_MS);
    if (!startedBeforeStop) {
      throw new ApiError(409, "recording_stopped", "This recording has already stopped");
    }
    if (body.startedAt < recording.started_at - LATE_TRACK_SLACK_MS) {
      throw new ApiError(409, "track_too_early", "This track began before the recording did");
    }
    // A mask is a small video of where the person is; anything else under that name isn't one.
    if (body.kind === "mask" && !/^video\//i.test(body.mimeType)) {
      throw new ApiError(400, "invalid_mask", "A mask track must be a video");
    }
    if (body.kind === "screen" && !/^video\//i.test(body.mimeType)) {
      throw new ApiError(400, "invalid_screen", "A screen track must be a video");
    }
    // Only an already-owned, matching legacy track may bypass the current format rule.
    if (!createTrackBody.safeParse(body).success) {
      const [existing] = body.trackId ? await this.db.query<{ id: string }>(
        `SELECT id FROM tracks WHERE id = $1 AND session_id = $2 AND recording_id = $3
           AND participant_id = $4 AND kind = $5 AND mime_type = $6`,
        [body.trackId, p.sessionId, body.recordingId, p.id, body.kind, body.mimeType],
      ) : [];
      if (!existing) createTrackBody.parse(body);
    }
    const trackId = body.trackId ?? newId("trk");
    if (recording.mine >= MAX_TRACKS_PER_PERSON) {
      const [known] = await this.db.query("SELECT 1 FROM tracks WHERE id = $1 AND participant_id = $2", [trackId, p.id]);
      if (!known) throw new ApiError(429, "too_many_tracks", "Too many tracks for one person in this recording");
    }
    // A retry of the same registration changes nothing, so filters set since then stay.
    const inserted = await this.db.query(
      `INSERT INTO tracks (id, session_id, recording_id, participant_id, kind, mime_type, started_at, filters)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [trackId, p.sessionId, body.recordingId, p.id, body.kind, body.mimeType, body.startedAt, storedFilters(body.filters)],
    );
    if (inserted.length === 0) {
      // A retry of the same registration is fine; anything else is an id collision or misuse.
      const [existing] = await this.db.query<{ participant_id: string; recording_id: string; kind: string }>(
        "SELECT participant_id, recording_id, kind FROM tracks WHERE id = $1",
        [trackId],
      );
      if (existing?.participant_id !== p.id || existing.recording_id !== body.recordingId || existing.kind !== body.kind) {
        throw new ApiError(409, "track_id_taken", "This track id is already in use");
      }
    }
    // What the person had on when this camera or mic track began, at that moment in the
    // recording. A shared screen has no filters of its own, and a mask only serves the blur.
    // (A retry adds nothing: the first registration said it.)
    if (inserted.length > 0 && (body.kind === "audio" || body.kind === "video")) {
      await this.db.query("INSERT INTO filter_changes (recording_id, participant_id, at_ms, filters) VALUES ($1, $2, $3, $4)", [
        body.recordingId,
        p.id,
        Math.max(0, body.startedAt - recording.started_at),
        storedFilters(body.filters),
      ]);
    }
    this.onProgress(p.sessionId);
    return { trackId };
  }

  /**
   * A person changes their filters during a session. Their finished files follow the call: the
   * choice is kept with its moment in each recording that is running (`at` is the device's
   * estimate of the server's clock when they chose, held between the recording's start and now),
   * and processing applies each choice from its moment on. The tracks also keep the latest
   * choice, which is what says a recording has filters at all. The uploads are never touched,
   * so nothing here is refused, whatever state the recordings are in.
   */
  async setFilters(p: Participant, filters: TrackFilters, at?: number) {
    const now = this.now();
    const running = await this.db.query<{ id: string; started_at: number }>(
      "SELECT id, started_at FROM recordings WHERE session_id = $1 AND status = 'recording' AND deleted_at IS NULL",
      [p.sessionId],
    );
    for (const r of running) {
      const when = Math.min(now, Math.max(Number(r.started_at), at ?? now));
      await this.db.query("INSERT INTO filter_changes (recording_id, participant_id, at_ms, filters) VALUES ($1, $2, $3, $4)", [
        r.id,
        p.id,
        when - Number(r.started_at),
        storedFilters(filters),
      ]);
    }
    await this.db.query(
      `UPDATE tracks t SET filters = $3 FROM recordings r
       WHERE r.id = t.recording_id AND t.session_id = $1 AND t.participant_id = $2
         AND r.status = 'recording' AND r.deleted_at IS NULL`,
      [p.sessionId, p.id, storedFilters(filters)],
    );
    return { filters };
  }

  async createUploadUrl(
    p: Participant,
    trackId: string,
    seq: number,
    body: z.infer<typeof uploadUrlBody>,
  ): Promise<UploadUrlResponse> {
    const track = await this.ownedTrack(p, trackId);
    const existing = await this.committedChunk(trackId, seq);
    if (existing) {
      if (existing.sha256 === body.sha256 && existing.bytes === body.bytes) return { committed: true };
      throw new ApiError(409, "chunk_conflict", `Chunk ${seq} was already committed with different content`);
    }
    if (track.status !== "recording") throw new ApiError(409, "track_closed", "Track is already complete");
    this.checkOpen(track);
    await this.checkQuota(p, track, body.bytes);

    // The track's own mime type, not the request's: it is what the worker will expect.
    return this.storage.presignPut(chunkStorageKey(p.sessionId, trackId, seq), {
      bytes: body.bytes,
      sha256: body.sha256,
      contentType: track.mime_type,
    });
  }

  async commitChunk(p: Participant, trackId: string, seq: number, body: z.infer<typeof commitChunkBody>) {
    const owned = await this.ownedTrack(p, trackId);
    this.checkOpen(owned);
    const key = chunkStorageKey(p.sessionId, trackId, seq);

    // Trust storage, not the client: the object must really be there, whole.
    const object = await this.storage.head(key);
    if (!object) throw new ApiError(409, "not_uploaded", `Chunk ${seq} is not in storage`);
    if (object.bytes !== body.bytes) {
      throw new ApiError(409, "size_mismatch", `Stored ${object.bytes} bytes, expected ${body.bytes}`);
    }
    if (object.sha256 && object.sha256 !== body.sha256) {
      throw new ApiError(409, "checksum_mismatch", `Stored chunk ${seq} does not match its checksum`);
    }

    const notify = await this.db.transaction(async (tx) => {
      // This lock conflicts with the processing-start update and purge's marker.
      // Processing collects after a holder commits. A chunk arriving after
      // collection gets its timestamp after acquiring the lock.
      const [recording] = await tx.query<{ deleted_at: Date | null; raw_deleted_at: Date | null }>("SELECT deleted_at, raw_deleted_at FROM recordings WHERE id = $1 FOR NO KEY UPDATE", [owned.recording_id]);
      checkRemoved(recording);
      const inserted = await tx.query(
        `INSERT INTO chunks (track_id, seq, start_ts, end_ts, bytes, sha256, storage_key, committed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
         ON CONFLICT (track_id, seq) DO NOTHING
         RETURNING seq`,
        [trackId, seq, body.startTs, body.endTs, body.bytes, body.sha256, key],
      );
      if (inserted.length === 0) {
        const [existing] = await tx.query<{ sha256: string }>("SELECT sha256 FROM chunks WHERE track_id = $1 AND seq = $2", [trackId, seq]);
        if (existing?.sha256 !== body.sha256) {
          throw new ApiError(409, "chunk_conflict", `Chunk ${seq} was already committed with different content`);
        }
        return;
      }
      const [track] = await tx.query<Pick<TrackRow, "kind" | "status">>("SELECT kind, status FROM tracks WHERE id = $1", [trackId]);
      if (track!.kind === "mask") {
        if (track!.status !== "complete") return;
        const [updated] = await tx.query<{ whole: boolean }>(
          `UPDATE tracks SET missing_seqs = array_remove(missing_seqs, $2), last_seq = greatest(last_seq, $2)
           WHERE id = $1 RETURNING coalesce(cardinality(missing_seqs), 0) = 0 AS whole`,
          [trackId, seq],
        );
        if (!updated?.whole) return;
      }
      await tx.query("UPDATE recordings SET media_version = media_version + 1 WHERE id = $1", [owned.recording_id]);
      if (track!.status !== "recording") return this.scheduleProcessing(owned.recording_id, tx);
    });
    notify?.();
    this.onProgress(p.sessionId);
    return { seq };
  }

  async completeTrack(
    p: Participant,
    trackId: string,
    body: z.infer<typeof completeTrackBody>,
  ): Promise<TrackCompletion> {
    const owned = await this.ownedTrack(p, trackId);
    this.checkOpen(owned);
    const { result, notify } = await this.db.transaction(async (tx): Promise<{ result: TrackCompletion; notify?: () => void }> => {
      const [recording] = await tx.query<{ deleted_at: Date | null; raw_deleted_at: Date | null }>("SELECT deleted_at, raw_deleted_at FROM recordings WHERE id = $1 FOR NO KEY UPDATE", [owned.recording_id]);
      checkRemoved(recording);
      const [track] = await tx.query<TrackRow>(
        `SELECT id, session_id, recording_id, participant_id, kind, mime_type, status, last_seq,
                missing_seqs[1:10001] AS missing_seqs, cardinality(missing_seqs) AS missing_count
         FROM tracks WHERE id = $1 FOR UPDATE`,
        [trackId],
      );
      if (track!.status !== "recording") {
        return {
          result: {
            trackId,
            status: track!.status,
            lastSeq: track!.last_seq ?? -1,
            missingSeqs: track!.missing_seqs ?? [],
            ...(track!.missing_count != null && track!.missing_count > MAX_COMPLETION_SEQ + 1
              ? { missingCount: track!.missing_count } : {}),
          },
        };
      }

      const [{ max_seq }] = (await tx.query<{ max_seq: number | null }>(
        "SELECT max(seq) AS max_seq FROM chunks WHERE track_id = $1",
        [trackId],
      )) as [{ max_seq: number | null }];
      // A crashed client sends null: every chunk it still had is uploaded by now,
      // so the highest committed seq is the real end of the recording.
      if (body.lastSeq !== null && body.lastSeq > (max_seq ?? -1) + MAX_SEQ_GAP) {
        throw new ApiError(400, "last_seq_too_high", "lastSeq is far beyond the last uploaded chunk");
      }
      const lastSeq = Math.max(body.lastSeq ?? -1, max_seq ?? -1);
      if (lastSeq > MAX_COMPLETION_SEQ) {
        throw new ApiError(400, "last_seq_too_high", "Track exceeds the completion sequence limit");
      }
      const [{ missing }] = (await tx.query<{ missing: number[] | null }>(
        `SELECT array_agg(s ORDER BY s) AS missing FROM generate_series(0, $2::int) AS s
         WHERE NOT EXISTS (SELECT 1 FROM chunks WHERE track_id = $1 AND seq = s)`,
        [trackId, lastSeq],
      )) as [{ missing: number[] | null }];
      const missingSeqs = missing ?? [];
      const status = body.interrupted ? "interrupted" : "complete";

      // A gap is recorded, not rejected: the client has nothing left to send, so
      // refusing would only make it retry forever. The worker decides what to do.
      await tx.query(
        `UPDATE tracks SET status = $2, stopped_at = $3, last_seq = $4, missing_seqs = $5 WHERE id = $1`,
        [trackId, status, body.stoppedAt, lastSeq, missingSeqs],
      );
      // Completion can make a mask usable or confirm a gap that needs whole-frame blur.
      if (track!.kind === "mask" && (missingSeqs.length > 0 || (status === "complete" && max_seq !== null))) {
        await tx.query("UPDATE recordings SET media_version = media_version + 1 WHERE id = $1", [owned.recording_id]);
      }
      return { result: { trackId, status, lastSeq, missingSeqs }, notify: await this.scheduleProcessing(owned.recording_id, tx) };
    });
    notify?.();
    this.onProgress(p.sessionId);
    return result;
  }

  /** Uploads stop UPLOAD_GRACE_DAYS after Stop (see above). */
  private checkOpen(rec: { stopped_at: number | null }) {
    if (rec.stopped_at !== null && this.now() > rec.stopped_at + UPLOAD_GRACE_MS) {
      throw new ApiError(409, "recording_closed", `This recording stopped more than ${UPLOAD_GRACE_DAYS} days ago and takes no more uploads`);
    }
  }

  /** This person's committed bytes in the recording, plus this chunk, against what its length allows. */
  private async checkQuota(p: Participant, track: TrackRow & { started_at: number; stopped_at: number | null }, bytes: number) {
    const [{ used }] = (await this.db.query<{ used: string }>(
      `SELECT coalesce(sum(c.bytes), 0)::text AS used FROM chunks c JOIN tracks t ON t.id = c.track_id
       WHERE t.recording_id = $1 AND t.participant_id = $2`,
      [track.recording_id, p.id],
    )) as [{ used: string }];
    const elapsedS = Math.max(0, (track.stopped_at ?? this.now()) - track.started_at) / 1000;
    const allowance = this.bytesPerSecond * (elapsedS + QUOTA_SLACK_S);
    if (Number(used) + bytes > allowance) {
      // The allowance is fixed after Stop, so the upload queue can park this refusal.
      const code = track.stopped_at === null ? "upload_quota" : "upload_quota_stopped";
      throw new ApiError(413, code, "This person has uploaded more than a recording of this length can hold");
    }
  }

  private async ownedTrack(p: Participant, trackId: string) {
    const [track] = await this.db.query<TrackRow & { deleted_at: Date | null; raw_deleted_at: Date | null; started_at: number; stopped_at: number | null }>(
      `SELECT t.id, t.session_id, t.recording_id, t.participant_id, t.mime_type, t.status,
              r.deleted_at, r.raw_deleted_at, r.started_at, r.stopped_at
       FROM tracks t JOIN recordings r ON r.id = t.recording_id
       WHERE t.id = $1 AND t.session_id = $2 AND t.participant_id = $3`,
      [trackId, p.sessionId, p.id],
    );
    // Same 404 for "doesn't exist" and "not yours", so ids can't be probed.
    if (!track) throw new ApiError(404, "track_not_found", "Track not found");
    checkRemoved(track);
    return track;
  }

  private async committedChunk(trackId: string, seq: number) {
    const [row] = await this.db.query<{ sha256: string; bytes: number }>(
      "SELECT sha256, bytes FROM chunks WHERE track_id = $1 AND seq = $2",
      [trackId, seq],
    );
    return row;
  }
}

/** How filters are kept on a track: null when nothing is switched on. */
const storedFilters = (f: TrackFilters | undefined) => (f && hasFileFilters(f) ? JSON.stringify(f) : null);

function checkRemoved(recording: { deleted_at: Date | null; raw_deleted_at: Date | null } | undefined) {
  // Only deletion of the whole recording tells the recorder to drop a local track.
  if (!recording || recording.deleted_at) throw new ApiError(410, "recording_deleted", "The host deleted this recording");
  if (recording.raw_deleted_at) throw new ApiError(409, "originals_removed", "The original uploads were removed after the retention period");
}
