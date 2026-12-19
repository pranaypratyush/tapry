import { STALE_REPORT_MS, type ChatMessage, type diagBody, type QualityAlert, type SessionState, type TalkTime, type telemetryBody } from "@tapry/shared";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { Db } from "./db";
import { ApiError } from "./errors";
import { hashToken, newId } from "./ids";
import type { ScheduleProcessing } from "./processing";

/** Lines of call diagnostics one person may add to the log in an hour. */
const DIAG_PER_HOUR = 400;

/** Text messages kept per session (the newest), and how many one person may send in a minute. */
export const CHAT_KEEP = 200;
export const CHAT_PER_MINUTE = 30;

export interface Participant {
  id: string;
  sessionId: string;
  role: "host" | "guest";
  /** A host who is never recorded. */
  producer: boolean;
  /** Recording alone in a solo session: they start and stop their own recording. */
  solo: boolean;
}

type Listener = (state: SessionState) => void;

/**
 * Who is subscribed to which session, plus pending throttled publishes. Separate from
 * LiveService so one hub can be shared by every LiveService in the process (see context.ts).
 */
export class LiveHub {
  private readonly epoch = randomUUID();
  private version = 0;

  nextSnapshot() {
    return { epoch: this.epoch, version: ++this.version };
  }

  readonly listeners = new Map<string, Set<Listener>>();
  readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  /** Latest quality report per session and participant. In memory: it only matters live. */
  readonly health = new Map<string, Map<string, SessionState["health"][number]>>();
  /** Text messages per session. In memory only: gone when the session ends or the server restarts. */
  readonly chat = new Map<string, { seq: number; messages: ChatMessage[] }>();
}

/**
 * Live session state: who is in the room, and whether a recording is running.
 *
 * The database is the source of truth. Every change publishes a full snapshot to
 * subscribers (SSE), and a new subscriber gets the current snapshot first, so a
 * client that reconnects after missing events is immediately correct again.
 *
 * Subscribers live in this process. With several web instances this needs a
 * shared channel (Redis pub/sub or Postgres LISTEN/NOTIFY).
 */
export class LiveService {
  private hub: LiveHub;
  private onStopped: ScheduleProcessing;
  private beforeRecording: ((sessionId: string) => Promise<void>) | undefined;
  private now: () => number;

  constructor(
    private db: Db,
    opts: {
      now?: () => number;
      hub?: LiveHub;
      onStopped?: ScheduleProcessing;
      /** Asked before a recording starts; throws to refuse it. */
      beforeRecording?: (sessionId: string) => Promise<void>;
    } = {},
  ) {
    this.beforeRecording = opts.beforeRecording;
    this.now = opts.now ?? Date.now;
    this.onStopped = opts.onStopped ?? (async () => undefined);
    this.hub = opts.hub ?? new LiveHub();
  }

  serverTime() {
    return this.now();
  }

  /** Resolve a participant bearer token for this session. */
  async authenticate(token: string | undefined, sessionId: string): Promise<Participant> {
    if (!token) throw new ApiError(401, "unauthorized", "Missing bearer token");
    const [row] = await this.db.query<{ id: string; session_id: string; role: Participant["role"]; producer: boolean; solo: boolean }>(
      // Solo for good: ending the session doesn't take the person's own recording away from them.
      `SELECT p.id, p.session_id, p.role, p.producer,
              (s.status = 'solo' OR NOT EXISTS (SELECT 1 FROM participants h WHERE h.session_id = s.id AND h.role = 'host')) AS solo
       FROM participants p JOIN sessions s ON s.id = p.session_id WHERE p.token_hash = $1`,
      [hashToken(token)],
    );
    if (!row) throw new ApiError(401, "unauthorized", "Unknown token");
    if (row.session_id !== sessionId) throw new ApiError(403, "forbidden", "Token is for a different session");
    return { id: row.id, sessionId: row.session_id, role: row.role, producer: row.producer, solo: row.solo };
  }

  /**
   * A host chooses to be a producer (in the call and at the controls, never recorded) or to be
   * recorded. Not while they have a track in a running recording: that would cut their file.
   */
  async setProducer(p: Participant, producer: boolean) {
    if (p.role !== "host") throw new ApiError(403, "forbidden", "Only a host can be a producer");
    if (producer) {
      const [busy] = await this.db.query(
        "SELECT 1 FROM tracks t JOIN recordings r ON r.id = t.recording_id WHERE t.participant_id = $1 AND r.status = 'recording' LIMIT 1",
        [p.id],
      );
      if (busy) throw new ApiError(409, "recording", "You're being recorded right now. Stop the recording first.");
    }
    await this.db.query("UPDATE participants SET producer = $2 WHERE id = $1", [p.id, producer]);
    await this.publish(p.sessionId);
  }

  /** How this person is shown in the call: mirrored on everyone's screen, or as the camera sees them. Display only. */
  async setAppearance(p: Participant, mirrored: boolean) {
    const [changed] = await this.db.query("UPDATE participants SET mirrored = $2 WHERE id = $1 AND mirrored <> $2 RETURNING id", [p.id, mirrored]);
    if (changed) await this.publish(p.sessionId);
  }

  async state(sessionId: string): Promise<SessionState> {
    // Take the version before reading: a slow read must not be newer because it finished last.
    const snapshot = this.hub.nextSnapshot();
    const [session] = await this.db.query<{ id: string; studio_id: string; status: "open" | "solo" | "ended" }>(
      "SELECT id, studio_id, status FROM sessions WHERE id = $1",
      [sessionId],
    );
    if (!session) throw new ApiError(404, "session_not_found", "Session not found");
    const [recording] = await this.db.query<{
      id: string;
      status: "recording" | "stopped";
      started_at: number;
      stopped_at: number | null;
    }>(
      `SELECT id, status, started_at, stopped_at FROM recordings WHERE session_id = $1 AND deleted_at IS NULL
       ORDER BY (status = 'recording') DESC, started_at DESC LIMIT 1`,
      [sessionId],
    );
    const participants = await this.db.query<{ id: string; display_name: string; role: "host" | "guest"; producer: boolean; mirrored: boolean }>(
      "SELECT id, display_name, role, producer, mirrored FROM participants WHERE session_id = $1 ORDER BY created_at",
      [sessionId],
    );
    const uploads = recording
      ? await this.db.query<{ participant_id: string; tracks: number; complete_tracks: number; missing_tracks: number; bytes: number }>(
          `SELECT t.participant_id,
                  count(DISTINCT t.id)::int AS tracks,
                  count(DISTINCT t.id) FILTER (WHERE t.status <> 'recording' AND coalesce(cardinality(t.missing_seqs), 0) = 0)::int AS complete_tracks,
                  count(DISTINCT t.id) FILTER (WHERE coalesce(cardinality(t.missing_seqs), 0) > 0)::int AS missing_tracks,
                  coalesce(sum(c.bytes), 0)::bigint AS bytes
           FROM tracks t LEFT JOIN chunks c ON c.track_id = t.id
           WHERE t.recording_id = $1 AND t.kind <> 'mask'
           GROUP BY t.participant_id`,
          [recording.id],
        )
      : [];
    return {
      snapshot,
      session: { id: session.id, studioId: session.studio_id, status: session.status },
      uploads: uploads.map((u) => ({
        participantId: u.participant_id,
        tracks: u.tracks,
        completeTracks: u.complete_tracks,
        ...(u.missing_tracks > 0 ? { missingTracks: u.missing_tracks } : {}),
        bytes: u.bytes,
      })),
      recording: recording
        ? { id: recording.id, status: recording.status, startedAt: recording.started_at, stoppedAt: recording.stopped_at }
        : null,
      participants: participants.map((p) => ({ id: p.id, displayName: p.display_name, role: p.role, producer: p.producer, mirrored: p.mirrored })),
      health: [...(this.hub.health.get(sessionId)?.values() ?? [])].filter((h) => participants.some((p) => p.id === h.participantId)),
      chatSeq: this.hub.chat.get(sessionId)?.seq ?? 0,
      serverTime: this.now(),
    };
  }

  /**
   * Someone in the session writes to the others. Kept in memory (the newest CHAT_KEEP), handed
   * to people in the session only, and dropped when the session ends. Never stored or logged.
   */
  async sendChat(p: Participant, text: string): Promise<ChatMessage> {
    await this.requireOpen(p.sessionId);
    const now = this.now();
    let sent = this.chatSent.get(p.id);
    if (!sent || now - sent.since > 60_000) this.chatSent.set(p.id, (sent = { since: now, count: 0 }));
    if (sent.count >= CHAT_PER_MINUTE) throw new ApiError(429, "too_many_messages", "That's a lot of messages. Wait a moment.");
    sent.count++;
    if (this.chatSent.size > 5000) for (const [id, s] of this.chatSent) if (now - s.since > 60_000) this.chatSent.delete(id);
    const chat = this.hub.chat.get(p.sessionId) ?? { seq: 0, messages: [] };
    this.hub.chat.set(p.sessionId, chat);
    const message: ChatMessage = { seq: ++chat.seq, participantId: p.id, text, at: this.now() };
    chat.messages.push(message);
    if (chat.messages.length > CHAT_KEEP) chat.messages.splice(0, chat.messages.length - CHAT_KEEP);
    await this.publish(p.sessionId);
    return message;
  }
  private chatSent = new Map<string, { since: number; count: number }>();

  /** The session's messages after number `after`, oldest first. */
  chatSince(p: Participant, after: number): { messages: ChatMessage[] } {
    return { messages: (this.hub.chat.get(p.sessionId)?.messages ?? []).filter((m) => m.seq > after) };
  }

  /** Host presses Record. The server timestamp is the shared reference every track aligns to. */
  async startRecording(host: Participant) {
    requireHost(host);
    await this.requireOpen(host.sessionId);
    // Tapry Cloud: the host's recording hours. Only here, before a recording exists.
    await this.beforeRecording?.(host.sessionId);
    const id = newId("rec");
    const [row] = await this.db.query<{ id: string }>(
      `INSERT INTO recordings (id, session_id, started_at, number)
       SELECT $1, $2, $3, coalesce(max(r.number), 0) + 1
       FROM sessions s LEFT JOIN sessions s2 ON s2.studio_id = s.studio_id LEFT JOIN recordings r ON r.session_id = s2.id
       WHERE s.id = $2
       ON CONFLICT (session_id) WHERE status = 'recording' DO NOTHING RETURNING id`,
      [id, host.sessionId, this.now()],
    );
    if (!row) throw new ApiError(409, "already_recording", "A recording is already running");
    await this.publish(host.sessionId);
    return this.state(host.sessionId);
  }

  /** Host presses Stop. Idempotent: stopping a stopped recording returns the current state. */
  async stopRecording(host: Participant, recordingId: string) {
    requireHost(host);
    const [rec] = await this.db.query("SELECT id FROM recordings WHERE id = $1 AND session_id = $2", [
      recordingId,
      host.sessionId,
    ]);
    if (!rec) throw new ApiError(404, "recording_not_found", "Recording not found");
    const notify = await this.db.transaction(async (tx) => {
      const stopped = await tx.query(
        "UPDATE recordings SET status = 'stopped', stopped_at = $2 WHERE id = $1 AND status = 'recording' RETURNING id",
        [recordingId, this.now()],
      );
      if (stopped.length > 0) return this.onStopped(recordingId, tx);
    });
    notify?.();
    await this.publish(host.sessionId);
    return this.state(host.sessionId);
  }

  /** Host leaves for good: stops any running recording and closes the room to new guests. */
  async endSession(host: Participant) {
    requireHost(host);
    const notifications = await this.db.transaction(async (tx) => {
      const rows = await tx.query<{ id: string }>(
        "UPDATE recordings SET status = 'stopped', stopped_at = $2 WHERE session_id = $1 AND status = 'recording' RETURNING id",
        [host.sessionId, this.now()],
      );
      await tx.query("UPDATE sessions SET status = 'ended', ended_at = now() WHERE id = $1 AND status IN ('open', 'solo')", [
        host.sessionId,
      ]);
      const notifications = [];
      for (const { id } of rows) notifications.push(await this.onStopped(id, tx));
      return notifications;
    });
    for (const notify of notifications) notify?.();
    this.hub.chat.delete(host.sessionId);
    await this.publish(host.sessionId);
    return this.state(host.sessionId);
  }

  /**
   * What a device says happened to its call: technical events, written to the log so a call
   * that misbehaves on someone's phone can be understood. At most DIAG_PER_HOUR lines an hour
   * per person; the rest are dropped. Nothing is stored.
   */
  reportDiag(p: Participant, body: z.infer<typeof diagBody>) {
    const now = Date.now();
    let seen = this.diagSeen.get(p.id);
    if (!seen || now - seen.since > 3_600_000) this.diagSeen.set(p.id, (seen = { since: now, count: 0 }));
    for (const e of body.events) {
      if (seen.count >= DIAG_PER_HOUR) return;
      seen.count++;
      // One line each, with nothing in it that could break the line.
      const detail = e.detail ? `: ${e.detail.replace(/[^\x20-\x7e]+/g, " ").trim()}` : "";
      console.log(`[diag] ${p.sessionId} ${p.id} ${p.role} +${(e.atMs / 1000).toFixed(1)}s ${e.code}${detail}`);
    }
    if (this.diagSeen.size > 5000) for (const [id, s] of this.diagSeen) if (now - s.since > 3_600_000) this.diagSeen.delete(id);
  }
  private diagSeen = new Map<string, { since: number; count: number }>();

  /**
   * A device's quality report (metadata only). Kept in memory, and pushed to the session when
   * it changes in a way the host would see; a report that only refreshes it isn't pushed.
   */
  reportHealth(p: Participant, body: z.infer<typeof telemetryBody>) {
    const reports = this.hub.health.get(p.sessionId) ?? new Map();
    this.hub.health.set(p.sessionId, reports);
    const before = reports.get(p.id);
    const alerts = [...new Set(body.alerts)].sort() as QualityAlert[];
    // Lag in whole minutes is what the host sees, so finer changes don't need a push.
    const minutes = (s: number | null) => (s === null ? -1 : Math.floor(s / 60));
    // Talk time moves every report; the host's shares only need it every 5 s.
    const talkKey = (t: TalkTime | null | undefined) => (t ? `${t.recordingId}:${Math.floor(t.ms / 5000)}` : "");
    const talk = body.talk ?? null;
    reports.set(p.id, { participantId: p.id, alerts, uploadBehindS: body.uploadBehindS, talk, reportedAt: this.now() });
    const changed =
      !before ||
      before.alerts.join() !== alerts.join() ||
      minutes(before.uploadBehindS) !== minutes(body.uploadBehindS) ||
      talkKey(before.talk) !== talkKey(talk) ||
      this.now() - before.reportedAt > STALE_REPORT_MS; // was stale: the host should see it's back
    if (changed) this.publishSoon(p.sessionId, 250);
  }

  /** Subscribe to state snapshots. The current state is delivered first. */
  async subscribe(sessionId: string, listener: Listener, signal?: AbortSignal): Promise<() => void> {
    const set = this.hub.listeners.get(sessionId) ?? new Set();
    this.hub.listeners.set(sessionId, set);
    set.add(listener);
    let active = true;
    const unsubscribe = () => {
      if (!active) return;
      active = false;
      signal?.removeEventListener("abort", unsubscribe);
      set.delete(listener);
      if (set.size === 0 && this.hub.listeners.get(sessionId) === set) this.hub.listeners.delete(sessionId);
    };
    signal?.addEventListener("abort", unsubscribe, { once: true });
    if (signal?.aborted) unsubscribe();
    try {
      if (active) {
        const state = await this.state(sessionId);
        if (active) listener(state);
      }
      return unsubscribe;
    } catch (err) {
      unsubscribe();
      throw err;
    }
  }

  /**
   * Publish at most once per interval per session. Upload progress changes with every
   * chunk from every participant; nobody needs those as separate events.
   */
  publishSoon(sessionId: string, intervalMs = 1000) {
    if (this.hub.pending.has(sessionId) || !this.hub.listeners.get(sessionId)?.size) return;
    this.hub.pending.set(
      sessionId,
      setTimeout(() => {
        this.hub.pending.delete(sessionId);
        this.publish(sessionId).catch((err) => console.error("[live] publish failed", err));
      }, intervalMs),
    );
  }

  /** Push a fresh snapshot to everyone in the session. */
  async publish(sessionId: string) {
    const set = this.hub.listeners.get(sessionId);
    if (!set?.size) return;
    const state = await this.state(sessionId);
    for (const listener of set) {
      try {
        listener(state);
      } catch (err) {
        console.error("[live] listener failed", err);
      }
    }
  }

  private async requireOpen(sessionId: string) {
    const [s] = await this.db.query<{ status: string }>("SELECT status FROM sessions WHERE id = $1", [sessionId]);
    if (s?.status !== "open" && s?.status !== "solo") throw new ApiError(409, "session_ended", "This session has ended");
  }
}

/** The host, or the one person of a solo session, who is their own host. */
function requireHost(p: Participant) {
  if (p.role !== "host" && !p.solo) throw new ApiError(403, "host_only", "Only the host can do this");
}
