import { randomBytes } from "node:crypto";
import type { SessionTicket, StudioSettings } from "@tapry/shared";
import { PREFLIGHT_TIMESLICE_MS } from "../src/lib/media/recording-preflight";
import { chromium, type Browser, type Page } from "@playwright/test";
import { authenticateHost, expect, recordedMimeTypes, test } from "./fixtures";

test.skip(({ browserName }) => browserName !== "chromium", "uses Chromium permissions and frame processing");

const join = (page: Page) => page.getByRole("button", { name: "Join the studio", exact: true });
const callOnly = (page: Page) => page.getByRole("button", { name: "Join call without recording" });
const qualified = (page: Page) => page.getByText("A short recording was created and read on this device.", { exact: false });
const failed = (page: Page) => page.getByText("The local recording check failed.", { exact: false });

async function studio(host: Page, settings?: Partial<StudioSettings>) {
  await authenticateHost(host);
  const created = await host.request.post("/api/studios", {
    data: { name: `Capture health ${randomBytes(4).toString("hex")}`, settings },
  });
  expect(created.status()).toBe(201);
  const { id, inviteCode } = await created.json();
  const opened = await host.request.post(`/api/studios/${id}/open`);
  expect(opened.status()).toBe(200);
  return { hostTicket: await opened.json() as SessionTicket, inviteUrl: new URL(`/join/${inviteCode}`, opened.url()).href };
}

// Keep the real two-camera, two-encoder runs within the laptop's CPU budget.
const liveSettings = { videoQuality: "720p", frameRate: "24" } as const;

async function openGreenRoom(page: Page, ticket: SessionTicket, origin?: string) {
  await page.addInitScript(t => localStorage.setItem(`tapry:ticket:${t.sessionId}`, JSON.stringify(t)), ticket);
  const path = `/session/${ticket.sessionId}`;
  await page.goto(origin ? new URL(path, origin).href : path);
}

async function enterHost(host: Page, ticket: SessionTicket, cameraOff = false) {
  await openGreenRoom(host, ticket);
  if (cameraOff) await host.getByRole("button", { name: "Record without video (audio only)" }).click();
  await host.getByRole("button", { name: "Enter the studio" }).click({ timeout: 20_000 });
  await expect(host.getByText("Connected", { exact: true })).toBeVisible({ timeout: 45_000 });
}

async function greenRoom(guest: Page, inviteUrl: string) {
  // Create a consented participant through the public API. The behavior under test starts at
  // the same green room and normal session ticket that the invite form would open.
  const joined = await guest.request.post(new URL("/api/join", inviteUrl).href, {
    data: { inviteCode: new URL(inviteUrl).pathname.split("/").at(-1), displayName: "Capture Guest", consent: true },
  });
  expect(joined.status()).toBe(201);
  await openGreenRoom(guest, await joined.json(), inviteUrl);
  await expect(join(guest)).toBeVisible();
}

async function guestPage(browser: Browser, run: (guest: Page) => Promise<void>) {
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  try { await run(await context.newPage()); }
  finally { await context.close(); }
}

interface SampleProbe {
  refuseVideo: boolean;
  refuseRead: boolean;
  attempts: { mime: string; timeslice?: number; chunks: number[] }[];
  reads: number[];
}

// Observe native MediaRecorder and Blob and supply faults at those browser boundaries.
async function instrumentSamples(page: Page, faults: { refuseVideo?: boolean; refuseRead?: boolean; firstVideo?: boolean } = {}) {
  await page.addInitScript(({ refuseVideo, refuseRead, firstVideo }) => {
    const w = window as unknown as Window & { sampleProbe: SampleProbe };
    const probe: SampleProbe = w.sampleProbe = { refuseVideo: !!refuseVideo, refuseRead: !!refuseRead, attempts: [], reads: [] };
    const Recorder = window.MediaRecorder;
    window.MediaRecorder = class extends Recorder {
      private attempt: SampleProbe["attempts"][number];
      constructor(stream: MediaStream, options?: MediaRecorderOptions) {
        const mime = options?.mimeType ?? "";
        const attempt = { mime, chunks: [] };
        probe.attempts.push(attempt);
        if (mime.startsWith("video") && (probe.refuseVideo || (firstVideo && mime.includes("vp9")))) {
          throw new DOMException("Injected codec initialization failure", "NotSupportedError");
        }
        super(stream, options);
        this.attempt = attempt;
        this.addEventListener("dataavailable", ({ data }) => {
          if (data.size) this.attempt.chunks.push(data.size);
        });
      }
      start(timeslice?: number) {
        this.attempt.timeslice = timeslice;
        super.start(timeslice);
      }
    };
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      if (probe.refuseRead) throw new DOMException("Injected readback failure", "NotReadableError");
      const result = await read.call(this);
      probe.reads.push(result.byteLength);
      return result;
    };
  }, faults);
}

const sampleProbe = (page: Page) => page.evaluate(() => (window as unknown as Window & { sampleProbe: SampleProbe }).sampleProbe);
const recordingRequests = (page: Page) => {
  const requests: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" && /\/(tracks|chunks)(\/|$)/.test(path)) requests.push(path);
  });
  return requests;
};

interface StoredChunk {
  trackId: string;
  seq: number;
  bytes: number;
}

const localChunks = (page: Page) => page.evaluate(async () => {
  const open = indexedDB.open("tapry-recorder");
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    const list = db.transaction("chunkMeta").objectStore("chunkMeta").getAll();
    return await new Promise<StoredChunk[]>((resolve, reject) => {
      list.onsuccess = () => resolve(list.result);
      list.onerror = () => reject(list.error);
    });
  } finally { db.close(); }
});

const offlineDigests = (page: Page, chunks: StoredChunk[]) => page.evaluate(async chunks => {
  const idb = indexedDB.open("tapry-recorder");
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    idb.onsuccess = () => resolve(idb.result);
    idb.onerror = () => reject(idb.error);
  });
  try {
    const sessionId = location.pathname.split("/").at(-1);
    const store = db.transaction("chunkData").objectStore("chunkData");
    const payloads = await Promise.all(chunks.map(({ trackId, seq }) => new Promise<ArrayBuffer>((resolve, reject) => {
      const req = store.get([sessionId!, trackId, seq]);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    })));
    return await Promise.all(payloads.map(async payload =>
      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", payload)), byte => byte.toString(16).padStart(2, "0")).join(""),
    ));
  } finally { db.close(); }
}, chunks);

test("reports delivered cadence and reads both native recording paths after a codec fails", async ({ page: host, browser }) => {
  const { inviteUrl } = await studio(host, { frameRate: "24" });
  await guestPage(browser, async guest => {
    // Give the native 30 fps fake source headroom over the studio's 24 fps requirement.
    await guest.addInitScript(() => {
      const devices = navigator.mediaDevices;
      const open = devices.getUserMedia.bind(devices);
      devices.getUserMedia = constraints => {
        const video = constraints?.video;
        return open(typeof video === "object"
          ? { ...constraints, video: { ...video, frameRate: { ideal: 30, max: 30 } } }
          : constraints);
      };
    });
    await instrumentSamples(guest, { firstVideo: true });
    const requests = recordingRequests(guest);
    await greenRoom(guest, inviteUrl);
    await expect(join(guest)).toBeDisabled();
    await expect(qualified(guest)).toBeVisible({ timeout: 20_000 });
    const cadence = guest.getByText(/Camera sample: \d+ × \d+, [\d.]+ fps \(requested 24 fps\)/);
    await expect(cadence).toBeVisible();
    const [, width, height, fps] = (await cadence.innerText()).match(/(\d+) × (\d+), ([\d.]+) fps/)!;
    expect(Number(width)).toBeGreaterThan(0);
    expect(Number(height)).toBeGreaterThan(0);
    expect(Number(fps)).toBeGreaterThan(15);
    expect(Number(fps)).toBeLessThanOrEqual(32);
    await expect(guest.getByText("Below the requested rate.")).toHaveCount(0);
    await expect(join(guest)).toBeEnabled();
    const { attempts, reads } = await sampleProbe(guest);
    expect(attempts.map(a => a.mime)).toEqual([
      "audio/webm;codecs=opus", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus",
    ]);
    const samples = [attempts[0]!, attempts[2]!];
    expect(samples.map(sample => sample.timeslice)).toEqual([PREFLIGHT_TIMESLICE_MS, PREFLIGHT_TIMESLICE_MS]);
    expect(reads).toEqual(samples.map(sample => sample.chunks.reduce((total, bytes) => total + bytes, 0)));
    expect(reads.every(bytes => bytes > 0)).toBe(true);
    expect(requests).toEqual([]);
    expect(await localChunks(guest)).toEqual([]);
  });
});

test("a readback failure blocks recording and Try again qualifies a fresh sample", async ({ page: host, browser }) => {
  const { inviteUrl } = await studio(host);
  await guestPage(browser, async guest => {
    await instrumentSamples(guest, { refuseRead: true });
    await greenRoom(guest, inviteUrl);
    await expect(failed(guest)).toBeVisible({ timeout: 20_000 });
    expect((await sampleProbe(guest)).attempts.some(a => a.chunks.length)).toBe(true);
    await expect(join(guest)).toBeDisabled();
    await guest.evaluate(() => { (window as unknown as Window & { sampleProbe: SampleProbe }).sampleProbe.refuseRead = false; });
    await guest.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(qualified(guest)).toBeVisible({ timeout: 20_000 });
    await expect(failed(guest)).toHaveCount(0);
    await expect(callOnly(guest)).toHaveCount(0);
    await expect(join(guest)).toBeEnabled();
  });
});

for (const name of ["camera", "microphone"]) {
  test(`denied ${name} permission shows recovery and prevents joining until permission is restored`, async ({ page: host }) => {
    const { inviteUrl } = await studio(host);
    // Fake devices still produce media, but the auto-accept UI flag overrides denials.
    const browser = await chromium.launch({
      channel: "chromium",
      args: ["--use-fake-device-for-media-stream=fps=30", "--mute-audio"],
      ignoreDefaultArgs: ["--use-fake-ui-for-media-stream"],
    });
    try {
      await guestPage(browser, async guest => {
        await instrumentSamples(guest);
        const cdp = await guest.context().newCDPSession(guest);
        const { targetInfo: { browserContextId } } = await cdp.send("Target.getTargetInfo");
        const setPermission = (setting: "denied" | "granted") => cdp.send("Browser.setPermission", {
          permission: { name }, setting, origin: new URL(inviteUrl).origin, browserContextId,
        });
        await setPermission("denied");
        await greenRoom(guest, inviteUrl);
        expect(await guest.evaluate(async name => (await navigator.permissions.query({ name } as PermissionDescriptor)).state, name)).toBe("denied");
        await expect(guest.getByText("allow access for this site", { exact: false })).toBeVisible();
        await expect(join(guest)).toBeDisabled();
        await expect(callOnly(guest)).toHaveCount(0);
        expect((await sampleProbe(guest)).attempts).toEqual([]);
        await setPermission("granted");
        await guest.getByRole("button", { name: "Try again", exact: true }).click();
        await expect(qualified(guest)).toBeVisible({ timeout: 20_000 });
        await expect(join(guest)).toBeEnabled();
      });
    } finally { await browser.close(); }
  });
}

test("a guest can send live video after a codec failure without recording their device", async ({ page: host, browser }) => {
  test.skip(!process.env.LIVEKIT_E2E_URL, "needs LiveKit (set LIVEKIT_BIN)");
  const { hostTicket, inviteUrl } = await studio(host, liveSettings);
  await enterHost(host, hostTicket);
  const hostUploads = uploadEvidence(host);
  await guestPage(browser, async guest => {
    await instrumentSamples(guest, { refuseVideo: true });
    const requests = recordingRequests(guest);
    await greenRoom(guest, inviteUrl);
    await expect(failed(guest)).toBeVisible({ timeout: 20_000 });
    await expect(join(guest)).toBeDisabled();
    await callOnly(guest).click();
    await expect(guest.getByText("Your device is not recording.", { exact: false })).toBeVisible();
    const video = host.getByTestId("remote-tile").filter({ hasText: "Capture Guest" }).locator("video");
    await expect.poll(() => video.evaluate(v => (v as HTMLVideoElement).videoWidth), { timeout: 30_000 }).toBeGreaterThan(0);
    await record(host);
    await expect(host.getByText("Recording unavailable", { exact: true }).first()).toBeVisible();
    await expect(guest.getByTestId("self-tile")).toHaveAttribute("data-recording", "on", { timeout: 30_000 });
    await expect.poll(() => hostUploads.committed.size, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
    expect(await recordedMimeTypes(host)).toEqual(["audio/webm;codecs=opus", "video/webm;codecs=vp9,opus"]);
    await stopRecording(host);
    await expect(guest.getByTestId("self-tile")).toHaveAttribute("data-recording", "off", { timeout: 30_000 });
    await expect(guest.getByText("Your device is not recording.", { exact: false }).first()).toBeVisible();
    expect((await sampleProbe(guest)).attempts.some(a => a.timeslice !== undefined && a.timeslice !== PREFLIGHT_TIMESLICE_MS)).toBe(false);
    expect(requests).toEqual([]);
  });
});

interface HealthProbe {
  slow: boolean;
  samples: { track: MediaStreamTrack; started: number; stopped?: number; frames: number; delivered: number; overlapping: boolean }[];
  caps: { fps: number; bitrate: number }[];
  senderErrors: string[];
}

async function instrumentHealth(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Window & {
      healthProbe: HealthProbe;
      MediaStreamTrackProcessor: new (options: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> };
    };
    const probe: HealthProbe = w.healthProbe = { slow: false, samples: [], caps: [], senderErrors: [] };
    const Processor = w.MediaStreamTrackProcessor;
    w.MediaStreamTrackProcessor = class {
      readable: ReadableStream<VideoFrame>;
      constructor({ track }: { track: MediaStreamTrack }) {
        const sample: HealthProbe["samples"][number] = {
          track, started: performance.now(), frames: 0, delivered: 0,
          overlapping: probe.samples.some(s => s.track.readyState === "live"),
        };
        probe.samples.push(sample);
        const stop = track.stop;
        track.stop = () => { sample.stopped = performance.now(); stop.call(track); };
        let lastDelivered = -Infinity;
        // Thin delivered diagnostic frames only. Leave the native source, call and recorder alone.
        this.readable = new Processor({ track }).readable.pipeThrough(new TransformStream({
          transform(frame, controller) {
            sample.frames++;
            const now = performance.now();
            if (now - lastDelivered >= 200 || !probe.slow) {
              lastDelivered = now;
              sample.delivered++;
              controller.enqueue(frame);
            }
            else frame.close();
          },
        }));
      }
    };
    const setParameters = RTCRtpSender.prototype.setParameters;
    RTCRtpSender.prototype.setParameters = async function (parameters) {
      try { await setParameters.call(this, parameters); }
      catch (err) {
        if (this.track?.kind === "video") probe.senderErrors.push(String(err));
        throw err;
      }
      const [encoding] = this.getParameters().encodings;
      if (this.track?.kind === "video" && encoding?.maxFramerate && encoding.maxBitrate) {
        probe.caps.push({ fps: encoding.maxFramerate, bitrate: encoding.maxBitrate });
      }
    };
  });
}

function uploadEvidence(guest: Page) {
  const tracks = new Map<string, { kind: string; mimeType: string }>();
  const committed = new Map<string, number>();
  const hashes = new Map<string, string>();
  const completed = new Map<string, number>();
  guest.on("response", res => {
    const req = res.request();
    if (!res.ok() || req.method() !== "POST") return;
    const path = new URL(req.url()).pathname;
    const chunk = path.match(/\/tracks\/([^/]+)\/chunks\/(\d+)\/commit$/);
    const complete = path.match(/\/tracks\/([^/]+)\/complete$/);
    if (chunk) {
      const key = `${chunk[1]}/${chunk[2]}`;
      const { bytes, sha256 } = req.postDataJSON();
      committed.set(key, bytes);
      hashes.set(key, sha256);
    }
    else if (complete) completed.set(complete[1]!, req.postDataJSON().lastSeq);
    else if (path.endsWith("/tracks")) {
      const { trackId, kind, mimeType } = req.postDataJSON();
      tracks.set(trackId, { kind, mimeType });
    }
  });
  return { tracks, committed, hashes, completed };
}

test.describe("camera mode qualification", () => {
  let cameraBrowser: Browser;
  test.beforeAll(async () => {
    // Chromium's default fake camera produces 20 fps even when getUserMedia requests more.
    cameraBrowser = await chromium.launch({
      channel: "chromium",
      args: ["--use-fake-device-for-media-stream=fps=30", "--use-fake-ui-for-media-stream", "--mute-audio"],
    });
  });
  test.afterAll(async () => { await cameraBrowser?.close(); });

  test("below-target capture offers a lower camera mode and measures it again before joining", async ({ page: host }) => {
    const { inviteUrl } = await studio(host, { frameRate: "24" });
    await guestPage(cameraBrowser, async guest => {
      await instrumentHealth(guest);
      await guest.addInitScript(() => {
        const devices = navigator.mediaDevices;
        const open = devices.getUserMedia.bind(devices);
        devices.getUserMedia = constraints => {
          const video = constraints?.video as MediaTrackConstraints | undefined;
          if (typeof video?.height === "object") {
            // Model a device that can deliver the studio's target only at 720p.
            // Both modes still provide actual native frames to preflight.
            if (video.height.ideal === 1080) return open({ ...constraints, video: { ...video, frameRate: { exact: 5 } } });
            if (video.height.ideal === 720) {
              Object.assign(window, { lowerModeRate: video.frameRate });
              return open({ ...constraints, video: { ...video, frameRate: { exact: 30 } } });
            }
          }
          return open(constraints);
        };
      });
      await greenRoom(guest, inviteUrl);
      const low = guest.getByText(/Camera sample: \d+ × \d+, (?:4\.\d+|5(?:\.\d+)?) fps \(requested 24 fps\)/);
      await expect(low).toBeVisible({ timeout: 15_000 });
      await expect(guest.getByText("Below the requested rate.")).toBeVisible();
      await guest.getByRole("button", { name: "Try a lower camera mode" }).click();
      await expect(guest.getByText(/Camera sample: 1280 × 720, [\d.]+ fps \(requested 24 fps\)/)).toBeVisible({ timeout: 15_000 });
      expect(await guest.evaluate(() => Reflect.get(window, "lowerModeRate"))).toEqual({ ideal: 24, max: 30 });
      await expect(qualified(guest)).toBeVisible();
      await expect(join(guest)).toBeEnabled();
      await expect(guest.getByRole("button", { name: "Use the studio camera mode" })).toBeVisible();
      await expect(guest.getByText("Below the requested rate.")).toHaveCount(0);
    });
  });

  test("a smaller mode with poorer cadence returns to the studio mode", async ({ page: host }) => {
    const { inviteUrl } = await studio(host);
    await guestPage(cameraBrowser, async guest => {
      await guest.addInitScript(() => {
        const devices = navigator.mediaDevices;
        const open = devices.getUserMedia.bind(devices);
        devices.getUserMedia = constraints => {
          const video = constraints?.video;
          if (typeof video !== "object") return open(constraints);
          const lower = typeof video.height === "object" && video.height.ideal === 720;
          return open({ ...constraints, video: { ...video, frameRate: { exact: lower ? 2 : 8 } } });
        };
      });
      await greenRoom(guest, inviteUrl);
      await guest.getByRole("button", { name: "Try a lower camera mode" }).click();
      await expect(guest.getByText("The smaller camera modes did not qualify.")).toBeVisible({ timeout: 20_000 });
      await expect(guest.getByText(/Camera sample: 1920 × 1080/)).toBeVisible();
      await expect(guest.getByRole("button", { name: "Try a lower camera mode" })).toHaveCount(0);
      await expect(qualified(guest)).toBeVisible();
      await expect(join(guest)).toBeEnabled();
    });
  });
});

type UploadEvidence = ReturnType<typeof uploadEvidence>;

async function expectEveryChunk(guest: Page, evidence: UploadEvidence) {
  const sessionRecorders = (await sampleProbe(guest)).attempts.filter(a => a.timeslice !== undefined && a.timeslice !== PREFLIGHT_TIMESLICE_MS);
  expect(sessionRecorders).toHaveLength(2);
  expect(evidence.tracks.size).toBe(2);
  for (const [id, track] of evidence.tracks) {
    const recorder = sessionRecorders.find(a => a.mime === track.mimeType);
    expect(recorder, track.kind).toBeDefined();
    const chunks = recorder!.chunks;
    expect(chunks.length).toBeGreaterThan(1);
    expect(evidence.completed.get(id)).toBe(chunks.length - 1);
    expect([...evidence.committed].filter(([key]) => key.startsWith(`${id}/`)).sort(
      ([a], [b]) => Number(a.split("/")[1]) - Number(b.split("/")[1]),
    )).toEqual(chunks.map((bytes, seq) => [`${id}/${seq}`, bytes]));
  }
  await expect.poll(() => localChunks(guest)).toEqual([]);
}

async function recordingAction(host: Page, name: "Record" | "Stop recording", path: RegExp) {
  const [response] = await Promise.all([
    host.waitForResponse(res => res.request().method() === "POST" && path.test(new URL(res.url()).pathname), { timeout: 60_000 }),
    host.getByRole("button", { name, exact: true }).click(),
  ]);
  expect(response.ok()).toBe(true);
}

const record = (host: Page) => recordingAction(host, "Record", /\/recordings$/);
const stopRecording = (host: Page) => recordingAction(host, "Stop recording", /\/recordings\/[^/]+\/stop$/);
const uploaded = (guest: Page) => expect(guest.getByTestId("local-upload")).toContainText("All of your recording is uploaded", { timeout: 60_000 });

test("bounded health samples warn, reduce two sender levels and recover without splitting capture", async ({ page: host, browser }) => {
  test.skip(!process.env.LIVEKIT_E2E_URL, "needs LiveKit (set LIVEKIT_BIN)");
  test.setTimeout(340_000);
  const { hostTicket, inviteUrl } = await studio(host, liveSettings);
  await enterHost(host, hostTicket, true);
  await guestPage(browser, async guest => {
    await instrumentSamples(guest, { firstVideo: true });
    await instrumentHealth(guest);
    const uploads = uploadEvidence(guest);
    await greenRoom(guest, inviteUrl);
    await join(guest).click({ timeout: 20_000 });
    await expect(guest.getByTestId("call-status")).toContainText("Call: connected", { timeout: 30_000 });
    const camera = guest.getByTestId("self-tile").locator("video");
    const cameraState = () => camera.evaluate(v => {
      const track = ((v as HTMLVideoElement).srcObject as MediaStream).getVideoTracks()[0]!;
      const { width, height, frameRate } = track.getSettings();
      return { id: track.id, width, height, frameRate, enabled: track.enabled };
    });
    const before = await cameraState();
    expect(before.height).toBeGreaterThan(0);
    await guest.evaluate(() => { (window as unknown as Window & { healthProbe: HealthProbe }).healthProbe.slow = true; });
    await record(host);
    const warning = guest.getByText("The camera is delivering fewer frames than requested.", { exact: false });
    const caps = () => guest.evaluate(() => (window as unknown as Window & { healthProbe: HealthProbe }).healthProbe.caps);
    const steps = async () => (await caps()).filter((cap, i, list) => i === 0 || cap.fps !== list[i - 1]!.fps);
    const reduced = [{ fps: 12, bitrate: 300_000 }, { fps: 6, bitrate: 150_000 }];
    try {
      await expect(warning).toBeVisible({ timeout: 35_000 });
      await expect.poll(async () => (await steps()).filter(cap => cap.fps !== 24), { timeout: 75_000 }).toEqual(reduced);
      expect(await cameraState()).toEqual(before);
      await expect(warning).toBeVisible();
      await guest.evaluate(() => { (window as unknown as Window & { healthProbe: HealthProbe }).healthProbe.slow = false; });
      await expect.poll(async () => {
        const all = await steps();
        return all.slice(all.findIndex(cap => cap.fps === 12));
      }, { timeout: 135_000 }).toEqual([...reduced, { fps: 12, bitrate: 300_000 }, { fps: 24, bitrate: 600_000 }]);
    } finally {
      const diagnostics = await guest.evaluate(() => {
        const { caps, senderErrors, samples } = (window as unknown as Window & { healthProbe: HealthProbe }).healthProbe;
        return { caps, senderErrors, samples: samples.map(({ track, ...sample }) => sample) };
      });
      await test.info().attach("sender-and-capture-samples", {
        contentType: "application/json",
        body: JSON.stringify(diagnostics, null, 2),
      });
    }
    await expect(warning).toHaveCount(0);
    expect(await cameraState()).toEqual(before);
    await stopRecording(host);
    await uploaded(guest);
    const samples = await guest.evaluate(() => (window as unknown as Window & { healthProbe: HealthProbe }).healthProbe.samples.map(
      ({ track, ...sample }) => ({ ...sample, ended: track.readyState === "ended" }),
    ));
    expect(samples.length).toBeGreaterThanOrEqual(11); // one preflight, four low and six healthy
    for (const [index, sample] of samples.entries()) {
      expect(sample.ended).toBe(true);
      expect(sample.overlapping).toBe(false);
      expect(sample.frames).toBeGreaterThan(0);
      expect(sample.stopped! - sample.started).toBeLessThan(5_000);
      if (index >= 2) expect(sample.started - samples[index - 1]!.stopped!).toBeGreaterThanOrEqual(14_900);
    }
    expect([...uploads.tracks.values()].map(t => t.mimeType).sort()).toEqual(["audio/webm;codecs=opus", "video/webm;codecs=vp8,opus"]);
    await expectEveryChunk(guest, uploads);
  });
});

test("offline chunks stay durable and retry with the same sequence and byte count", async ({ page: host, browser }) => {
  test.setTimeout(270_000);
  const { hostTicket, inviteUrl } = await studio(host, liveSettings);
  await enterHost(host, hostTicket);
  await guestPage(browser, async guest => {
    await instrumentSamples(guest);
    const uploads = uploadEvidence(guest);
    await guest.addInitScript(() => {
      const failed: string[] = [];
      Object.assign(window, { offlineUploadFailures: failed });
      const fetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const chunk = new URL(url, location.href).pathname.match(/\/tracks\/([^/]+)\/chunks\/(\d+)\/upload-url$/);
        const offline = !navigator.onLine;
        try { return await fetch(input, init); }
        catch (err) {
          // Chromium can reject a fetch while offline before emitting a network request.
          if (offline && chunk) failed.push(`${chunk[1]}/${chunk[2]}`);
          throw err;
        }
      };
    });
    await greenRoom(guest, inviteUrl);
    await join(guest).click({ timeout: 20_000 });
    await record(host);
    await expect.poll(() => new Set([...uploads.committed.keys()].map(key => key.split("/")[0])).size, { timeout: 60_000 }).toBe(2);
    await guest.context().setOffline(true);
    await expect.poll(async () => {
      const chunks = await localChunks(guest);
      const failed: string[] = await guest.evaluate(() => Reflect.get(window, "offlineUploadFailures"));
      return new Set(chunks.map(chunk => chunk.trackId)).size === 2 &&
        chunks.some(chunk => failed.includes(`${chunk.trackId}/${chunk.seq}`));
    }, { timeout: 20_000 }).toBe(true);
    const offline = await localChunks(guest);
    const digests = await offlineDigests(guest, offline);
    expect(offline.every(chunk => chunk.bytes > 0)).toBe(true);
    for (const chunk of offline) {
      expect(uploads.committed.has(`${chunk.trackId}/${chunk.seq}`)).toBe(false);
    }
    await guest.context().setOffline(false);
    await expect.poll(() => offline.every(c => uploads.committed.get(`${c.trackId}/${c.seq}`) === c.bytes), {
      timeout: 60_000,
    }).toBe(true);
    expect(offline.map(c => uploads.hashes.get(`${c.trackId}/${c.seq}`))).toEqual(digests);
    await stopRecording(host);
    await uploaded(guest);
    await expectEveryChunk(guest, uploads);
  });
});
