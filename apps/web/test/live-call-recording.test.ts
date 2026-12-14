import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CompletedTrack, TrackInfo } from "@tapry/recorder";
import type { SessionTicket } from "@tapry/shared";
import { asMediaRecorder, FakeMediaRecorder, text } from "../../../packages/recorder/test/fakes";
import { getPipeline, RecordingController } from "../src/lib/client/recording";
import { estimateClock } from "../src/lib/client/clock";

vi.mock("../src/lib/client/api", () => ({ loadTicket: () => null }));
vi.mock("../src/lib/client/filters", () => ({
  fileFilters: () => ({}), getFilterPrefs: () => ({}), parseFilters: () => undefined, trackRegistered: () => {},
}));
vi.mock("../src/lib/client/diag", () => ({ diagFor: () => () => {}, isAppleWebKit: () => false }));

class Input extends EventTarget {
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  stop = vi.fn();
  constructor(readonly kind: "audio" | "video", readonly id: string) { super(); }
  getSettings() { return { height: 720 }; }
}

class Stream {
  constructor(private tracks: Input[]) {}
  getTracks() { return [...this.tracks]; }
  getAudioTracks() { return this.tracks.filter((track) => track.kind === "audio"); }
  getVideoTracks() { return this.tracks.filter((track) => track.kind === "video"); }
  addTrack(track: Input) { this.tracks.push(track); }
  removeTrack(track: Input) { this.tracks = this.tracks.filter((other) => other !== track); }
}

const ticket = {
  sessionId: "session", participantId: "guest", token: "test", studio: { settings: { videoQuality: "720p" } },
} as SessionTicket;

function record(stream: Stream) {
  const onError = vi.fn();
  const controller = new RecordingController({ ticket, stream: stream as unknown as MediaStream, clockOffsetMs: 0, onError });
  return { controller, onError };
}

function trackServer(holdChunk?: (data: string) => Promise<void> | undefined) {
  const uploads = new Map<string, string>();
  const completed: CompletedTrack[] = [];
  const registered: (Pick<TrackInfo, "trackId" | "kind"> & { recordingId: string })[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "PUT") {
      const data = text(init.body as ArrayBuffer);
      await holdChunk?.(data);
      uploads.set(url, data);
    } else if (url.endsWith("/upload-url")) {
      return Response.json({ url: url.replace(/\/upload-url$/, "") });
    } else if (url.endsWith("/complete")) {
      completed.push(JSON.parse(String(init.body)));
    } else if (url.endsWith("/tracks")) {
      registered.push(JSON.parse(String(init.body)));
    }
    return new Response();
  });
  return { uploads, completed, registered };
}

beforeEach(() => {
  FakeMediaRecorder.instances = [];
  vi.stubGlobal("MediaStream", Stream);
  vi.stubGlobal("MediaRecorder", asMediaRecorder);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("starts the next take after a camera stop timeout and ignores the old recorder's late events", async () => {
  let releaseChunk!: () => void;
  const pending = new Promise<void>((resolve) => { releaseChunk = resolve; });
  let uploadStarted!: () => void;
  const uploading = new Promise<void>((resolve) => { uploadStarted = resolve; });
  const server = trackServer((data) => {
    if (data !== "first camera chunk") return;
    uploadStarted();
    return pending;
  });
  const { controller, onError } = record(new Stream([new Input("audio", "mic"), new Input("video", "camera")]));
  await controller.sync("first");
  const { queue, store } = await getPipeline();
  const firstCamera = FakeMediaRecorder.instances[1]!;
  const firstCameraId = server.registered.find((track) => track.kind === "video")!.trackId;
  vi.spyOn(firstCamera, "stop").mockImplementationOnce(() => { firstCamera.state = "inactive"; });
  firstCamera.emit("first camera chunk");
  await uploading;
  expect(await store.getChunk(ticket.sessionId, firstCameraId, 0)).toBeDefined();

  vi.useFakeTimers();
  try {
    const stop = controller.stop();
    const next = controller.sync("second");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(controller.recordingId).toBeNull();
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2);
    expect(controller.recordingId).toBe("second");
    await Promise.all([stop, next]);
    expect(FakeMediaRecorder.instances).toHaveLength(4);
    expect(await store.getTrack(ticket.sessionId, firstCameraId)).toMatchObject({ interrupted: true, lastSeq: 0 });
    expect(server.completed.some((track) => track.trackId === firstCameraId)).toBe(false);

    firstCamera.emit("late camera chunk");
    firstCamera.dispatchEvent(new Event("error"));
    firstCamera.dispatchEvent(new Event("stop"));
    FakeMediaRecorder.instances[2]!.emit("next mic chunk");
    await controller.stop();
  } finally {
    releaseChunk();
    vi.useRealTimers();
  }
  await queue.drain();
  expect([...server.uploads.values()].sort()).toEqual(["first camera chunk", "next mic chunk"]);
  expect(server.completed.filter((track) => track.trackId === firstCameraId)).toEqual([
    expect.objectContaining({ interrupted: true, lastSeq: 0 }),
  ]);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("did not finish stopping") }));
});

it("records and uploads a replacement mic piece while the camera stays live", async () => {
  const server = trackServer();
  const mic = new Input("audio", "original");
  const camera = new Input("video", "camera");
  const capture = new Stream([mic, camera]);
  const { controller } = record(capture);
  await controller.sync("take");
  const originalRecorder = FakeMediaRecorder.instances[0]!;
  originalRecorder.emit("before interruption");
  mic.readyState = "ended";
  mic.dispatchEvent(new Event("ended"));
  originalRecorder.stop();

  const replacement = new Input("audio", "replacement");
  capture.removeTrack(mic);
  capture.addTrack(replacement);
  await controller.sync("take");
  const recorder = FakeMediaRecorder.instances.find((instance) => {
    const tracks = (instance.stream as Stream).getTracks();
    return tracks.length === 1 && tracks[0] === replacement;
  });
  expect(recorder?.state).toBe("recording");
  expect(camera.readyState).toBe("live");
  expect(camera.stop).not.toHaveBeenCalled();
  expect((FakeMediaRecorder.instances[3]?.stream as Stream).getTracks()).toEqual([camera, replacement]);
  recorder!.emit("after interruption");
  await controller.sync("take");
  expect(FakeMediaRecorder.instances).toHaveLength(4);
  await controller.stop();
  await (await getPipeline()).queue.drain();

  const audio = server.registered.filter((track) => track.kind === "audio");
  expect(audio.map((track) => track.recordingId)).toEqual(["take", "take"]);
  expect(audio[0]?.trackId).not.toBe(audio[1]?.trackId);
  expect(server.uploads.get(`/api/sessions/session/tracks/${audio[0]?.trackId}/chunks/0`)).toBe("before interruption");
  expect(server.uploads.get(`/api/sessions/session/tracks/${audio[1]?.trackId}/chunks/0`)).toBe("after interruption");
  expect(server.completed).toEqual(expect.arrayContaining([
    expect.objectContaining({ trackId: audio[1]?.trackId, lastSeq: 0 }),
  ]));
});


it("uses server time for rejoined audio and video despite a guest wall-clock jump", async () => {
  let elapsed = 0;
  let serverTime = 1_000_000;
  let wall = 1_800_000;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  vi.spyOn(Date, "now").mockImplementation(() => wall);
  const server = trackServer();
  const { store, queue, maskQueue } = await getPipeline();
  queue.close(); maskQueue.close();
  async function start() {
    const clock = await estimateClock(async () => serverTime, { samples: 1 });
    const controller = new RecordingController({ ticket, clockOffsetMs: clock.offsetMs, onError: err => { throw err; },
      stream: new Stream([new Input("audio", "mic"), new Input("video", "cam")]) as unknown as MediaStream });
    await controller.sync("take");
    return { controller, audio: FakeMediaRecorder.instances.at(-2)!, video: FakeMediaRecorder.instances.at(-1)! };
  }
  const first = await start();
  elapsed = 1000; serverTime += 1000; wall -= 60_000;
  first.audio.emit("a1"); first.video.emit("v1");
  await first.controller.stop();
  elapsed = 2000; serverTime += 1000; wall += 1000;
  const second = await start();
  elapsed = 3000; serverTime += 1000; wall += 1000;
  second.audio.emit("a2"); second.video.emit("v2");
  await second.controller.stop();
  for (const kind of ["audio", "video"] as const) {
    const [before, after] = server.registered.filter(t => t.kind === kind);
    expect(before!.trackId).not.toBe(after!.trackId);
    const oldChunk = (await store.listChunks(ticket.sessionId, before!.trackId))[0]!;
    const newChunk = (await store.listChunks(ticket.sessionId, after!.trackId))[0]!;
    expect([oldChunk.startTs, oldChunk.endTs, newChunk.startTs, newChunk.endTs]).toEqual([1_000_000, 1_001_000, 1_002_000, 1_003_000]);
  }
});
