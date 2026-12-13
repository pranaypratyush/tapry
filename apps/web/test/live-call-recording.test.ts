import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CompletedTrack, TrackInfo } from "@tapry/recorder";
import type { SessionTicket } from "@tapry/shared";
import { asMediaRecorder, FakeMediaRecorder, text } from "../../../packages/recorder/test/fakes";
import { getPipeline, RecordingController } from "../src/lib/client/recording";

vi.mock("../src/lib/client/api", () => ({ loadTicket: () => null }));
vi.mock("../src/lib/client/filters", () => ({
  fileFilters: () => ({}), getFilterPrefs: () => ({}), parseFilters: () => undefined, trackRegistered: () => {},
}));
vi.mock("../src/lib/client/diag", () => ({ diagFor: () => () => {}, isAppleWebKit: () => false }));

class Input extends EventTarget {
  enabled = true;
  readyState: MediaStreamTrackState = "live";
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
  const server = trackServer((data) => data === "first camera chunk" ? pending : undefined);
  const { controller, onError } = record(new Stream([new Input("audio", "mic"), new Input("video", "camera")]));
  await controller.sync("first");
  const { queue, store } = await getPipeline();
  const firstCamera = FakeMediaRecorder.instances[1]!;
  const firstCameraId = server.registered.find((track) => track.kind === "video")!.trackId;
  vi.spyOn(firstCamera, "stop").mockImplementationOnce(() => { firstCamera.state = "inactive"; });
  firstCamera.emit("first camera chunk");
  await vi.waitFor(async () => expect(await store.getChunk(ticket.sessionId, firstCameraId, 0)).toBeDefined());

  vi.useFakeTimers();
  try {
    const stop = controller.stop();
    const next = controller.sync("second");
    await vi.advanceTimersByTimeAsync(5_001);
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
