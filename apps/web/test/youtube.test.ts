import { describe, expect, it, vi } from "vitest";
import { YouTubeBroadcasts, type BroadcastEgress } from "../src/server/youtube";
import { expectOk, setup } from "./harness";

const airing = { id: "EG_session", state: "live" as const };
const finished = { id: "EG_session", state: "idle" as const };
const egress = () => ({
  start: vi.fn<BroadcastEgress["start"]>(async () => airing),
  find: vi.fn<BroadcastEgress["find"]>(async () => airing),
  stop: vi.fn<BroadcastEgress["stop"]>(async () => finished),
});

describe("YouTube broadcast", () => {
  it("is off by default", async () => {
    const t = await setup();
    const host = t.client({ token: t.host.token });
    const path = `/sessions/${t.sessionId}/youtube`;
    expect(await t.services.youtube.disclosesBroadcast(t.sessionId)).toBe(false);
    expect((await host.get(path)).body).toEqual({ enabled: false });
    expect((await host.post(path)).status).toBe(404);
  });

  it("gives the operator's host one destination lease, independent of recording", async () => {
    const live = egress();
    const t = await setup(undefined, { youtube: live, allowSignup: true });
    const path = `/sessions/${t.sessionId}/youtube`;
    const host = t.client({ token: t.host.token });
    const guest = t.client({ token: t.guest.token });
    expect((await t.client().post(path)).status).toBe(401);
    expect((await guest.get(path)).body).toEqual({ enabled: false });
    expect(await t.services.youtube.disclosesBroadcast(t.sessionId)).toBe(true);
    expect((await guest.post(path)).status).toBe(403);
    expect((await guest.del(path)).status).toBe(403);
    const account = t.client();
    await expectOk(account.post("/auth/signup", { email: "other@example.com", name: "Other", password: "correct horse battery" }));
    const studio = (await expectOk(account.post("/studios", { name: "Their studio" }))).body;
    const other = (await expectOk(account.post(`/studios/${studio.id}/open`))).body;
    expect((await t.client({ token: other.token }).post(`/sessions/${other.sessionId}/youtube`)).status).toBe(403);

    const results = await Promise.all([host.post(path), host.post(path)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(live.start.mock.calls).toEqual([[t.sessionId]]);
    expect((await host.get(path)).body).toEqual({ enabled: true, state: "live", reachable: true });
    const second = (await expectOk(t.hostBrowser.post("/studios", { name: "Other studio" }))).body;
    const otherHost = (await expectOk(t.hostBrowser.post(`/studios/${second.id}/open`))).body;
    expect((await t.client({ token: otherHost.token }).post(`/sessions/${otherHost.sessionId}/youtube`)).status).toBe(409);

    expect((await host.del(path)).body).toMatchObject({ state: "stopping" });
    await t.services.youtube.reconcile();
    expect(live.stop.mock.calls).toEqual([[airing.id]]);
    expect((await host.get(path)).body).toMatchObject({ state: "idle" });
    expect(await t.db.query("SELECT status FROM recordings WHERE id = $1", [t.recordingId])).toEqual([{ status: "recording" }]);
  });

  it("recovers a lost Start response after restart and retries cleanup after room close", async () => {
    const live = egress();
    live.start.mockRejectedValueOnce(new Error("Provider details must stay private"));
    live.stop.mockRejectedValueOnce(new Error("Provider details must stay private"));
    const t = await setup(undefined, { youtube: live });
    const host = t.client({ token: t.host.token });
    const path = `/sessions/${t.sessionId}/youtube`;
    const started = await host.post(path);
    expect(started.body).toEqual({ enabled: true, state: "starting", reachable: false });
    const restarted = new YouTubeBroadcasts(t.db, live);
    await restarted.reconcile();
    expect(live.find).toHaveBeenCalledWith(t.sessionId, null);
    expect((await host.get(path)).body).toMatchObject({ state: "live" });
    await expectOk(host.post(`/sessions/${t.sessionId}/end`));
    await restarted.reconcile();
    expect((await host.get(path)).body).toMatchObject({ state: "stopping", reachable: false });
    await restarted.reconcile();
    expect((await host.get(path)).body).toMatchObject({ state: "idle" });
    expect(live.stop).toHaveBeenCalledTimes(2);
    expect((await host.post(path)).status).toBe(409);
  });

  it("still warns late guests after a restart without the key while an existing feed can be active", async () => {
    const live = egress();
    const t = await setup(undefined, { youtube: live });
    const host = t.client({ token: t.host.token });
    const path = `/sessions/${t.sessionId}/youtube`;
    await expectOk(host.post(path));

    const withoutKey = new YouTubeBroadcasts(t.db, null);
    expect(await withoutKey.disclosesBroadcast(t.sessionId)).toBe(true);

    await expectOk(host.del(path));
    expect(await withoutKey.disclosesBroadcast(t.sessionId)).toBe(true);
    await t.services.youtube.reconcile();
    expect(await withoutKey.disclosesBroadcast(t.sessionId)).toBe(false);
  });

  it("does not block DB access, uploads, or a second poll while the provider is unresponsive", async () => {
    const live = egress();
    let markEntered!: () => void;
    let finishFind!: (value: typeof airing) => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const result = new Promise<typeof airing>((resolve) => { finishFind = resolve; });
    live.find.mockImplementationOnce(() => {
      markEntered();
      return result;
    });
    const t = await setup(undefined, { youtube: live });
    const host = t.client({ token: t.host.token });
    const path = `/sessions/${t.sessionId}/youtube`;
    await expectOk(host.post(path));
    const reconcile = t.services.youtube.reconcile();
    await entered;
    const accessible = Promise.all([
      t.db.query("SELECT id FROM recordings WHERE id = $1", [t.recordingId]),
      t.call(`/sessions/${t.sessionId}/tracks`, {
        recordingId: t.recordingId, kind: "audio", mimeType: "audio/webm;codecs=opus", startedAt: t.now(),
      }),
      t.services.youtube.reconcile(),
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Database blocked behind LiveKit")), 3000);
      });
      const [recordings, uploadTrack] = await Promise.race([accessible, deadline]);
      expect(recordings).toEqual([{ id: t.recordingId }]);
      expect(uploadTrack.status).toBe(201);
      expect(live.find).toHaveBeenCalledTimes(1);
      expect((await host.del(path)).body).toMatchObject({ state: "stopping" });
    } finally {
      clearTimeout(timer);
      finishFind(airing);
      await reconcile;
    }
    expect((await host.get(path)).body).toMatchObject({ state: "stopping" });
    await t.services.youtube.reconcile();
    expect((await host.get(path)).body).toMatchObject({ state: "idle" });
  });

});

describe("LiveKit YouTube transport", () => {
  it("serializes the pinned SDK request and finds only its redacted live destination after a lost response", async () => {
    const { youtubeEgress } = await import("../src/server/youtube");
    const target = "rtmps://a.rtmps.youtube.com:443/live2/";
    const fixtureKey = "abc-fixture-xyz";
    const outbound = vi.fn<typeof fetch>();
    const startInfo = {
      egressId: airing.id,
      roomName: "session",
      status: "EGRESS_ACTIVE",
    };
    const response = (url: string, id: string) => ({
      ...startInfo,
      egressId: id,
      egress: { template: { layout: "speaker" }, outputs: [{ stream: { urls: [url] } }] },
    });
    outbound
      .mockResolvedValueOnce(Response.json(startInfo))
      .mockResolvedValueOnce(Response.json({
        items: [
          response(target + "{oth...key}", "EG_other"),
          response(target + "{abc...xyz}", airing.id),
        ],
      }));
    vi.stubGlobal("fetch", outbound);
    try {
      const client = youtubeEgress({
        url: "ws://livekit.test", apiKey: "fixture", apiSecret: "fixture-not-a-production-key",
      }, fixtureKey);
      expect(await client.start("session")).toEqual(airing);
      expect(await client.find("session", null)).toEqual(airing);
      const [url, request] = outbound.mock.calls[0]!;
      expect(String(url)).toBe("http://livekit.test/twirp/livekit.Egress/StartEgress");
      expect(JSON.parse(String(request?.body))).toMatchObject({
        roomName: "session",
        template: { layout: "speaker" },
        advanced: { width: 1280, height: 720, framerate: 30, keyFrameInterval: 2, audioCodec: "AAC" },
        outputs: [{ stream: { protocol: "RTMP", urls: [target + fixtureKey] } }],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
