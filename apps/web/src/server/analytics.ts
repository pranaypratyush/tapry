// Product events for Tapry Cloud: the steps a host's account takes on the way to a finished
// recording, sent to PostHog from this server so we can see where people get stuck.
//
// What is sent: the event's name, an opaque id for the account (a hash, never our database id,
// a name or an email) and a few counts. Never media, transcript or chat text, names, addresses,
// or anything typed. Nothing runs in anyone's browser: guests' pages, sessions and recordings
// load no analytics at all. Off unless TAPRY_CLOUD=true and POSTHOG_KEY are both set, so a
// self-hosted server never sends anything.
import { createHash } from "node:crypto";
import type { Db } from "./db";

export type ProductEvent =
  | "signed_up"
  | "studio_created"
  | "studio_opened"
  | "guest_joined"
  | "recording_started"
  | "recording_stopped"
  | "files_downloaded";

export interface AnalyticsConfig {
  /** PostHog project API key (public, write-only). */
  key: string;
  /** PostHog ingestion host, e.g. https://eu.i.posthog.com. */
  host: string;
}

type Props = Record<string, string | number | boolean>;
type Send = (url: string, init: RequestInit) => Promise<Response>;

const SEND_TIMEOUT_MS = 3000;

export class ProductEvents {
  constructor(
    private readonly db: Db,
    private readonly cfg: AnalyticsConfig | null,
    private readonly send: Send = (url, init) => fetch(url, init),
  ) {}

  get on(): boolean {
    return this.cfg !== null;
  }

  /** The id PostHog sees for an account: a hash, so it can't be matched to our database. */
  static distinctId(accountId: string): string {
    return createHash("sha256").update(`tapry-account:${accountId}`).digest("hex").slice(0, 32);
  }

  /** Records an event for an account. Never waits for PostHog and never fails the request. */
  capture(accountId: string, event: ProductEvent, properties: Props = {}): void {
    if (!this.cfg) return;
    const { key, host } = this.cfg;
    const body = JSON.stringify({
      api_key: key,
      event,
      distinct_id: ProductEvents.distinctId(accountId),
      timestamp: new Date().toISOString(),
      properties: {
        ...properties,
        // No person profiles, no location from the address (it would be this server's anyway).
        $process_person_profile: false,
        $geoip_disable: true,
        $lib: "tapry-server",
      },
    });
    void this.send(`${host.replace(/\/$/, "")}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
      .then((res) => {
        if (!res.ok) console.warn(`[analytics] ${event} not accepted: status ${res.status}`);
      })
      .catch((err: unknown) => console.warn(`[analytics] ${event} not sent: ${err instanceof Error ? err.name : "error"}`));
  }

  /** Records an event for the account that owns a session's studio (a guest's step counts for the host). */
  async captureForSession(sessionId: string, event: ProductEvent, properties: Props = {}): Promise<void> {
    if (!this.cfg) return;
    try {
      const [row] = await this.db.query<{ owner_id: string }>(
        "SELECT st.owner_id FROM sessions s JOIN studios st ON st.id = s.studio_id WHERE s.id = $1",
        [sessionId],
      );
      if (row) this.capture(row.owner_id, event, properties);
    } catch {
      // Analytics never gets in the way of recording.
    }
  }
}
