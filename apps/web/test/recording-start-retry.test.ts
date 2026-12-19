import { afterEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ fail: "", started: [] as string[], stopped: [] as string[], mimes: [] as Array<[string, string]> }));
vi.mock("@tapry/recorder", () => {
  class Store { static async open() { return new Store(); } async listTracks() { return []; } async getTrack() { return undefined; } }
  class Recorder {
    constructor(private opts: { kind: string; mimeType: string }) { state.mimes.push([opts.kind, opts.mimeType]); }
    async start() { if (state.fail === this.opts.kind) { state.fail = ""; throw new Error("start failed"); } state.started.push(this.opts.kind); }
    async stop() { state.stopped.push(this.opts.kind); }
  }
  class Queue { async resume() {} progress() { return {}; } }
  return { IndexedDBChunkStore: Store, MemoryChunkStore: Store, TrackRecorder: Recorder, UploadQueue: Queue,
    TrackGoneError: class extends Error {}, createHttpTransport: () => ({}), pickMimeType: () => "video/webm" };
});
vi.mock("../src/lib/client/filters", () => ({ fileFilters: () => ({}), getFilterPrefs: () => ({}), parseFilters: () => undefined, trackRegistered: () => {} }));
vi.mock("../src/lib/client/diag", () => ({ diagFor: () => () => {}, isAppleWebKit: () => false }));
import { RecordingController } from "../src/lib/client/recording";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); state.started = []; state.stopped = []; state.mimes = []; });
describe.each(["audio", "video"])("startup failure for %s", (kind) => {
  it("keeps the successful kind and retries the missing kind once", async () => {
    vi.useFakeTimers(); state.fail = kind;
    const audio = { kind: "audio", readyState: "live", getSettings: () => ({}) };
    const video = { kind: "video", readyState: "live", getSettings: () => ({ height: 720 }) };
    class Stream { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } getAudioTracks() { return this.tracks.filter(t => t === audio); } getVideoTracks() { return this.tracks.filter(t => t === video); } }
    vi.stubGlobal("MediaStream", Stream);
    const errors: unknown[] = [];
    const controller = new RecordingController({ ticket: { sessionId: "s", participantId: "p", token: "t", studio: { settings: { videoQuality: "720p" } } } as never,
      stream: new Stream([audio, video]) as unknown as MediaStream, clockOffsetMs: 0, onError: e => errors.push(e) });
    await controller.sync("r");
    expect(state.started).toHaveLength(1);
    await controller.sync("r");
    await vi.advanceTimersByTimeAsync(1000);
    await controller.sync("r");
    expect(state.started.sort()).toEqual(["audio", "video"]);
    expect(errors).toHaveLength(1);
    await controller.stop();
    expect(state.stopped.sort()).toEqual(["audio", "video"]);
  });
});


it("starts each recording kind with its sampled MIME type", async () => {
  const audio = { kind: "audio", readyState: "live", getSettings: () => ({}) };
  const video = { kind: "video", readyState: "live", getSettings: () => ({ height: 720 }) };
  class Stream { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } getAudioTracks() { return this.tracks.filter(t => t === audio); } getVideoTracks() { return this.tracks.filter(t => t === video); } }
  vi.stubGlobal("MediaStream", Stream);
  const controller = new RecordingController({ ticket: { sessionId: "s", participantId: "p", token: "t", studio: { settings: { videoQuality: "720p" } } } as never,
    stream: new Stream([audio, video]) as unknown as MediaStream, clockOffsetMs: 0, onError: e => { throw e; },
    recordingMimes: { audio: "audio/mp4", video: "video/mp4" } });
  await controller.sync("r");
  expect(state.mimes).toEqual([["audio", "audio/mp4"], ["video", "video/mp4"]]);
  await controller.stop();
});


it("never starts recording for a guest who joined call-only", async () => {
  const audio = { kind: "audio", readyState: "live", getSettings: () => ({}) };
  class Stream { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } getAudioTracks() { return this.tracks; } getVideoTracks() { return []; } }
  vi.stubGlobal("MediaStream", Stream);
  const controller = new RecordingController({ ticket: { sessionId: "s", participantId: "p", token: "t", studio: { settings: { videoQuality: "720p" } } } as never,
    stream: new Stream([audio]) as unknown as MediaStream, clockOffsetMs: 0, callOnly: true, onError: e => { throw e; } });
  await controller.sync("r");
  expect(state.started).toEqual([]);
  expect(controller.recordingId).toBeNull();
});

it("does not start a camera recorder without a sampled video format", async () => {
  const audio = { kind: "audio", readyState: "live", getSettings: () => ({}) };
  const video = { kind: "video", readyState: "live", getSettings: () => ({ height: 720 }) };
  class Stream { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } getAudioTracks() { return this.tracks.filter(t => t === audio); } getVideoTracks() { return this.tracks.filter(t => t === video); } }
  vi.stubGlobal("MediaStream", Stream);
  const errors: unknown[] = [];
  const controller = new RecordingController({ ticket: { sessionId: "s", participantId: "p", token: "t", studio: { settings: { videoQuality: "720p" } } } as never,
    stream: new Stream([audio, video]) as unknown as MediaStream, clockOffsetMs: 0, recordingMimes: { audio: "audio/mp4" }, onError: e => errors.push(e) });
  await controller.sync("r");
  expect(state.started).toEqual(["audio"]);
  expect(errors).toEqual([expect.objectContaining({ message: expect.stringContaining("camera recording has not been checked") })]);
  await controller.stop();
});
