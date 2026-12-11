import {
  AudioCodec,
  EgressClient,
  EgressStatus,
  EncodingOptions,
  Output,
  StartEgressRequest,
  StreamOutput,
  StreamProtocol,
  TemplateSource,
  VideoCodec,
  type EgressInfo,
} from "livekit-server-sdk";
import type { CallConfig } from "./call";
import type { Db } from "./db";
import { ApiError } from "./errors";
import type { Participant } from "./live";

const YOUTUBE_INGEST = "rtmps://a.rtmps.youtube.com:443/live2/";
const START_SETTLE_SECONDS = 90;

type State = "starting" | "live" | "stopping" | "failed" | "idle";
export type BroadcastStatus = { enabled: false } | { enabled: true; state: State; reachable: boolean };
type ProviderState = "starting" | "live" | "stopping" | "failed" | "idle";
type BroadcastEgressInfo = { id: string; state: ProviderState };

export interface BroadcastEgress {
  start(room: string): Promise<BroadcastEgressInfo>;
  find(room: string, id: string | null): Promise<BroadcastEgressInfo | null>;
  stop(id: string): Promise<BroadcastEgressInfo>;
}

export function youtubeEgress(call: CallConfig, key: string, serverUrl?: string): BroadcastEgress {
  const client = new EgressClient(serverUrl ?? call.url, call.apiKey, call.apiSecret, { requestTimeout: 20 });
  return {
    async start(room) {
      return providerInfo(await client.startEgress(new StartEgressRequest({
        roomName: room,
        source: { case: "template", value: new TemplateSource({ layout: "speaker" }) },
        encoding: { case: "advanced", value: new EncodingOptions({
          width: 1280, height: 720, framerate: 30, videoCodec: VideoCodec.H264_MAIN,
          videoBitrate: 8000, keyFrameInterval: 2, audioCodec: AudioCodec.AAC,
          audioFrequency: 44100, audioBitrate: 128,
        }) },
        outputs: [new Output({
          config: { case: "stream", value: new StreamOutput({
            protocol: StreamProtocol.RTMP, urls: [YOUTUBE_INGEST + key],
          }) },
        })],
      })));
    },
    async find(room, id) {
      const matches = await client.listEgress(id ? { egressId: id } : { roomName: room, active: true });
      const found = matches.find((info) => id ? info.egressId === id : isYouTubeBroadcast(info, room, key));
      return found ? providerInfo(found) : null;
    },
    async stop(id) {
      return providerInfo(await client.stopEgress(id));
    },
  };
}

function isYouTubeBroadcast(info: EgressInfo, room: string, key: string) {
  const visible = Math.min(3, Math.floor(key.length / 3));
  const redaction = `{${key.slice(0, visible)}...${key.slice(key.length - visible)}}`;
  const destinations = new Set([YOUTUBE_INGEST + key, YOUTUBE_INGEST + redaction]);
  // Only adopt the room-composite YouTube output after a lost Start response.
  // LiveKit can redact the destination key when reporting its configuration.
  return info.roomName === room && info.request.case === "egress" &&
    info.request.value.source.case === "template" &&
    info.request.value.outputs.some(({ config }) => config.case === "stream" &&
      config.value.urls.some((url) => destinations.has(url)));
}

function providerInfo(info: EgressInfo): BroadcastEgressInfo {
  const state = {
    [EgressStatus.EGRESS_STARTING]: "starting",
    [EgressStatus.EGRESS_ACTIVE]: "live",
    [EgressStatus.EGRESS_ENDING]: "stopping",
    [EgressStatus.EGRESS_COMPLETE]: "idle",
    [EgressStatus.EGRESS_FAILED]: "failed",
    [EgressStatus.EGRESS_ABORTED]: "failed",
    [EgressStatus.EGRESS_LIMIT_REACHED]: "failed",
  } as const;
  return { id: info.egressId, state: state[info.status] };
}

type BroadcastRow = {
  session_id: string;
  attempt_id: string;
  egress_id: string | null;
  state: State;
};

const activeStates = "('starting', 'live', 'stopping')";

export class YouTubeBroadcasts {
  constructor(private db: Db, private egress: BroadcastEgress | null) {}

  async status(host: Participant): Promise<BroadcastStatus> {
    if (!this.egress || host.role !== "host" || host.solo || !(await this.isOperatorStudio(host.sessionId))) return { enabled: false };
    const [row] = await this.db.query<{ state: State; reachable: boolean }>(
      "SELECT state, reachable AND checked_at > now() - interval '30 seconds' AS reachable FROM youtube_broadcasts WHERE session_id = $1",
      [host.sessionId],
    );
    const state = row?.state ?? "idle";
    return { enabled: true, state, reachable: state === "idle" || state === "failed" || !!row?.reachable };
  }

  async start(host: Participant): Promise<BroadcastStatus> {
    const egress = await this.requireHost(host);
    const attempt = crypto.randomUUID();
    const reserved = await this.db.transaction(async (tx) => {
      const [session] = await tx.query<{ status: string }>("SELECT status FROM sessions WHERE id = $1 FOR UPDATE", [host.sessionId]);
      if (session?.status !== "open") throw new ApiError(409, "session_ended", "This session has ended");
      await tx.query("DELETE FROM youtube_broadcasts WHERE session_id = $1 AND state IN ('idle', 'failed')", [host.sessionId]);
      // The global unique index arbitrates between unrelated studios competing for the key.
      return (await tx.query(
        `INSERT INTO youtube_broadcasts (session_id, attempt_id, state, settle_at)
         VALUES ($1, $2, 'starting', now() + make_interval(secs => $3))
         ON CONFLICT DO NOTHING RETURNING attempt_id`,
        [host.sessionId, attempt, START_SETTLE_SECONDS],
      )).length > 0;
    });
    if (!reserved) {
      const status = await this.status(host);
      if (status.enabled && ["starting", "live", "stopping"].includes(status.state)) return status;
      throw new ApiError(409, "broadcast_busy", "The YouTube destination is already in use");
    }

    let started: BroadcastEgressInfo;
    try {
      started = await egress.start(host.sessionId);
    } catch {
      await this.db.query("UPDATE youtube_broadcasts SET reachable = false WHERE attempt_id = $1", [attempt]);
      // A dropped response does not mean Start failed. Reconcile before releasing the key.
      return this.status(host);
    }
    await this.db.query(
      `UPDATE youtube_broadcasts SET egress_id = $2, state = CASE WHEN state = 'stopping' THEN state ELSE $3 END
       WHERE attempt_id = $1 AND state IN ${activeStates}`,
      [attempt, started.id, started.state],
    );
    return this.status(host);
  }

  async stop(host: Participant): Promise<BroadcastStatus> {
    await this.requireHost(host);
    await this.db.query(
      `UPDATE youtube_broadcasts SET state = 'stopping' WHERE session_id = $1 AND state IN ${activeStates}`,
      [host.sessionId],
    );
    return this.status(host);
  }

  /** One small status/cleanup loop. Recording and room closure never wait on LiveKit. */
  async reconcile(): Promise<void> {
    const egress = this.egress;
    if (!egress) return;
    const poll = crypto.randomUUID();
    // Two SDK calls can take at most 40 seconds. A durable lease keeps two app
    // processes from stopping the same job, without holding a DB transaction open.
    const [row] = await this.db.query<BroadcastRow & { ended: boolean; settled: boolean }>(
      `UPDATE youtube_broadcasts b SET poll_token = $1, poll_until = now() + interval '60 seconds'
       FROM sessions s WHERE b.session_id = s.id AND b.state IN ${activeStates}
       AND (b.poll_until IS NULL OR b.poll_until < now())
       RETURNING b.*, s.status <> 'open' AS ended, b.settle_at < now() AS settled`,
      [poll],
    );
    if (!row) return;
    let next = row.ended ? "stopping" as const : row.state;
    let id = row.egress_id;
    let reachable = true;
    try {
      const info = await egress.find(row.session_id, id);
      if (info) {
        id = info.id;
        if (info.state === "idle" || info.state === "failed") next = info.state;
        else if (next === "stopping") {
          if (info.state !== "stopping") {
            const [ownsLease] = await this.db.query(
              `SELECT 1 FROM youtube_broadcasts WHERE attempt_id = $1 AND poll_token = $2
               AND poll_until > now() AND state IN ${activeStates}`, [row.attempt_id, poll],
            );
            if (!ownsLease) return;
            const result = await egress.stop(id);
            if (result.state === "idle" || result.state === "failed") next = result.state;
          }
        } else next = info.state;
      } else if (id || row.settled) next = next === "stopping" ? "idle" : "failed";
    } catch {
      reachable = false;
      // Keep the lease if Egress is unavailable. Provider errors may contain the stream key.
    }
    await this.db.query(
      `UPDATE youtube_broadcasts SET egress_id = COALESCE($2, egress_id),
       state = CASE
         WHEN $2::text IS NULL AND egress_id IS NOT NULL THEN state
         WHEN state = 'stopping' AND $3 IN ('starting', 'live') THEN state
         ELSE $3 END,
       reachable = $4, checked_at = now(), poll_token = NULL, poll_until = NULL
       WHERE attempt_id = $1 AND poll_token = $5 AND state IN ${activeStates}`,
      [row.attempt_id, id, next, reachable, poll],
    );
  }

  /** Rendered on the server with the green room so a late guest sees it before joining. */
  async disclosesBroadcast(sessionId: string) {
    if (this.egress && await this.isOperatorStudio(sessionId)) return true;
    // LiveKit can still be sending after the web process restarts without a stream key.
    const [active] = await this.db.query(
      `SELECT 1 FROM youtube_broadcasts WHERE session_id = $1 AND state IN ${activeStates}`, [sessionId],
    );
    return !!active;
  }

  private async isOperatorStudio(sessionId: string) {
    // The key belongs to the server operator. A signed-up account cannot broadcast to it.
    const [row] = await this.db.query(
      `SELECT u.id FROM sessions s JOIN studios st ON st.id = s.studio_id JOIN users u ON u.id = st.owner_id
       WHERE s.id = $1 AND u.is_admin`, [sessionId],
    );
    return !!row;
  }

  private async requireHost(p: Participant) {
    if (!this.egress) throw new ApiError(404, "broadcast_disabled", "YouTube broadcasting is not configured");
    if (p.role !== "host" || p.solo || !(await this.isOperatorStudio(p.sessionId))) {
      throw new ApiError(403, "host_only", "Only the operator's studio host can broadcast");
    }
    return this.egress;
  }
}
