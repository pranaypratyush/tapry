// Product events (Tapry Cloud only): what reaches PostHog, and that nothing does elsewhere.
import { describe, expect, it, vi } from "vitest";
import { ProductEvents } from "../src/server/analytics";
import { loadConfig } from "../src/server/config";
import { createServices } from "../src/server/services";
import { expectOk, FakeStorage, setup } from "./harness";

const flush = () => new Promise((r) => setTimeout(r, 20));

function recorder() {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const send = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(null, { status: 200 });
  });
  return { sent, send };
}

describe("product events", () => {
  it("sends only the event, an opaque account id and counts", async () => {
    const { sent, send } = recorder();
    const events = new ProductEvents({ query: async () => [] } as never, { key: "phc_test_key_123", host: "https://eu.i.posthog.com/" }, send);
    events.capture("usr_abc", "files_downloaded", { what: "zip", files: 4 });
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://eu.i.posthog.com/i/v0/e/");
    const body = sent[0]!.body;
    expect(body).toMatchObject({ api_key: "phc_test_key_123", event: "files_downloaded" });
    // Never our database id: a hash of it.
    expect(body.distinct_id).toBe(ProductEvents.distinctId("usr_abc"));
    expect(JSON.stringify(body)).not.toContain("usr_abc");
    expect(body.properties).toEqual({ what: "zip", files: 4, $process_person_profile: false, $geoip_disable: true, $lib: "tapry-server" });
  });

  it("never fails the request when PostHog can't be reached", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const events = new ProductEvents({ query: async () => [] } as never, { key: "phc_test_key_123", host: "https://eu.i.posthog.com" }, async () => {
      throw new TypeError("network down");
    });
    expect(() => events.capture("usr_abc", "signed_up")).not.toThrow();
    await flush();
    expect(warn).toHaveBeenCalledWith("[analytics] signed_up not sent: TypeError");
    warn.mockRestore();
  });

  it("does nothing without a key", async () => {
    const { sent, send } = recorder();
    const events = new ProductEvents({ query: async () => [] } as never, null, send);
    expect(events.on).toBe(false);
    events.capture("usr_abc", "signed_up");
    await events.captureForSession("ses_x", "guest_joined");
    await flush();
    expect(sent).toHaveLength(0);
  });

  it("stays off on a self-hosted server even when a key is given", async () => {
    const t = await setup();
    const selfHosted = createServices(t.db, new FakeStorage(), { auth: { allowSignup: true }, analytics: { key: "phc_test_key_123", host: "https://eu.i.posthog.com" } });
    expect(selfHosted.events.on).toBe(false);
    const cloud = createServices(t.db, new FakeStorage(), { auth: { allowSignup: true }, billing: { cloud: true }, analytics: { key: "phc_test_key_123", host: "https://eu.i.posthog.com" } });
    expect(cloud.events.on).toBe(true);
  });

  it("counts a guest joining for the studio's account, with nothing about the guest", async () => {
    const t = await setup();
    const { sent, send } = recorder();
    const events = new ProductEvents(t.db, { key: "phc_test_key_123", host: "https://eu.i.posthog.com" }, send);
    await events.captureForSession(t.sessionId, "guest_joined");
    await flush();
    expect(sent).toHaveLength(1);
    const [owner] = await t.db.query<{ owner_id: string }>("SELECT owner_id FROM studios WHERE id = $1", [t.studio.id]);
    expect(sent[0]!.body.distinct_id).toBe(ProductEvents.distinctId(owner!.owner_id));
    expect(JSON.stringify(sent[0]!.body)).not.toMatch(/Guest|Host|example\.com|My Podcast/);
    await expectOk(t.hostBrowser.get(`/studios/${t.studio.id}`));
  });

  it("is read from the environment only on Tapry Cloud; an empty host (as Compose passes it) means the EU host", () => {
    const base = { S3_BUCKET: "b", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" };
    expect(loadConfig({ ...base, POSTHOG_KEY: "phc_test_key_123", POSTHOG_HOST: "" }).analytics).toBeNull();
    expect(loadConfig({ ...base, TAPRY_CLOUD: "true", POSTHOG_KEY: "", POSTHOG_HOST: "" }).analytics).toBeNull();
    expect(loadConfig({ ...base, TAPRY_CLOUD: "true", POSTHOG_KEY: "phc_test_key_123", POSTHOG_HOST: "" }).analytics).toEqual({ key: "phc_test_key_123", host: "https://eu.i.posthog.com" });
  });
});
