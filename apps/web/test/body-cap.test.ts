import { describe, expect, it } from "vitest";
import { createServer, setup } from "./harness";

const CAP = 256 * 1024;

describe("JSON request body limits", () => {
  it("stops reading an oversized stream and returns 413", async () => {
    const t = await setup();
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls > 10) throw new Error("read beyond the cap");
        controller.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
      cancel() { cancelled = true; },
    });
    const req = new Request("https://app.test/api/sessions/x/tracks", {
      method: "POST", headers: { authorization: `Bearer ${t.guest.token}` },
      body: stream, duplex: "half",
    } as RequestInit);
    const res = await t.api.createTrack(req, { sessionId: t.sessionId });
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });

  it("accepts valid JSON through the cap and preserves malformed JSON errors", async () => {
    const t = await setup();
    const path = `/sessions/${t.sessionId}/tracks`;
    const json = JSON.stringify({ recordingId: t.recordingId, kind: "audio", mimeType: "audio/webm", startedAt: t.now() });
    expect((await t.call(path, json)).status).toBe(201);
    expect((await t.call(path, json + " ".repeat(CAP - Buffer.byteLength(json)))).status).toBe(201);
    expect(await t.call(path, "{" )).toMatchObject({ status: 400, body: { error: "invalid_json" } });
  });
  it("caps the optional process-again body", async () => {
    const t = await setup();
    const cookie = [...t.hostBrowser.jar].map(([key, value]) => `${key}=${value}`).join("; ");
    const request = (body: string) => new Request("https://app.test/api/process", { method: "POST", headers: { cookie }, body });
    const params = { studioId: t.studio.id, recordingId: t.recordingId };
    expect((await t.api.processRecording(request(" ".repeat(CAP + 1)), params)).status).toBe(413);
    expect((await t.api.processRecording(request("{"), params)).status).toBe(400);
  });

  it("stops oversized billing webhook streams before buffering them", async () => {
    const t = await createServer(undefined, { billing: { cloud: true }, billingWebhook: { provider: "lemonsqueezy", secret: "test", prices: {} } });
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { if (++pulls > 8) throw new Error("read beyond the cap"); controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel() { cancelled = true; },
    });
    const req = new Request("https://app.test/api/billing/webhook", { method: "POST", body, duplex: "half" } as RequestInit);
    expect((await t.api.billingWebhook(req, {})).status).toBe(413);
    expect(cancelled).toBe(true);
  });

});
