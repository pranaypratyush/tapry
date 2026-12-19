import { afterEach, expect, it, vi } from "vitest";
import { sampleRecording, sampleRecordingPaths } from "../src/lib/media/recording-preflight";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("tries another supported codec after an empty recording and reads the sample locally", async () => {
  vi.useFakeTimers();
  const made: string[] = [];
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus" || type === "audio/mp4;codecs=mp4a.40.2"; }
    state = "inactive";
    constructor(_stream: unknown, opts: { mimeType: string }) { super(); made.push(opts.mimeType); }
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      const event = new Event("dataavailable") as Event & { data: Blob };
      event.data = new Blob([made.length === 1 ? "" : "sample"]);
      this.dispatchEvent(event); this.dispatchEvent(new Event("stop"));
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const track = { stop: vi.fn() };
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [track] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toEqual({ mimeType: "audio/mp4;codecs=mp4a.40.2", bytes: 6 });
  expect(made).toEqual(["audio/webm;codecs=opus", "audio/mp4;codecs=mp4a.40.2"]);
  expect(track.stop).not.toHaveBeenCalled();
});

it("returns unavailable and cleans up if the owner aborts an unfinished test", async () => {
  const stopped = vi.fn();
  class Recorder extends EventTarget {
    static isTypeSupported() { return true; }
    state = "inactive";
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; stopped(); }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const signal = new AbortController();
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { signal: signal.signal });
  signal.abort();
  expect(await pending).toBeNull();
  expect(stopped).toHaveBeenCalledOnce();
});


it("does not report success when local sample readback fails", async () => {
  vi.useFakeTimers();
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus"; }
    state = "inactive";
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      const event = new Event("dataavailable") as Event & { data: Blob };
      event.data = new Blob(["sample"]);
      this.dispatchEvent(event); this.dispatchEvent(new Event("stop"));
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  vi.spyOn(Blob.prototype, "arrayBuffer").mockRejectedValue(new Error("unreadable"));
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("accepts data from a device that takes five seconds to stop", async () => {
  vi.useFakeTimers();
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus"; }
    state = "inactive";
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      setTimeout(() => {
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["sample"]) }));
        this.dispatchEvent(new Event("stop"));
      }, 5000);
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(5500);
  expect(await pending).toEqual({ mimeType: "audio/webm;codecs=opus", bytes: 6 });
});

it("allows time for readback when the sample arrives near the stop deadline", async () => {
  vi.useFakeTimers();
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus"; }
    state = "inactive";
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      setTimeout(() => {
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["sample"]) }));
        this.dispatchEvent(new Event("stop"));
      }, 7900);
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const read = Blob.prototype.arrayBuffer;
  vi.spyOn(Blob.prototype, "arrayBuffer").mockImplementation(async function (this: Blob) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return read.call(this);
  });
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(9400);
  expect(await pending).toEqual({ mimeType: "audio/webm;codecs=opus", bytes: 6 });
});

it("does not qualify a stalled stop that yielded no data", async () => {
  vi.useFakeTimers();
  const stopped = vi.fn();
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus"; }
    state = "inactive";
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; stopped(); }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(8500);
  expect(await pending).toBeNull();
  expect(stopped).toHaveBeenCalledOnce();
});


it("reads back an emitted timeslice before qualifying a stalled stop", async () => {
  vi.useFakeTimers();
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus"; }
    state = "inactive";
    start(timeslice?: number) {
      this.state = "recording";
      if (timeslice) setTimeout(() => {
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["sample"]) }));
      }, timeslice);
    }
    stop() { this.state = "inactive"; }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const read = vi.spyOn(Blob.prototype, "arrayBuffer");
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(8500);
  expect(await pending).toEqual({ mimeType: "audio/webm;codecs=opus", bytes: 6, slowStop: true });
  expect(read).toHaveBeenCalledOnce();
});

it("reports a fallback as untested when the remaining budget is shorter than its stop window", async () => {
  vi.useFakeTimers();
  const formats: string[] = [];
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus" || type === "audio/mp4;codecs=mp4a.40.2"; }
    state = "inactive";
    constructor(_stream: unknown, opts: { mimeType: string }) { super(); formats.push(opts.mimeType); }
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      if (formats.length === 1) setTimeout(() => this.dispatchEvent(new Event("stop")), 7100);
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const stream = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;
  const pending = sampleRecording(stream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(9000);
  expect(await pending).toEqual({ untested: true });
  expect(formats).toEqual(["audio/webm;codecs=opus"]);
});


it("samples audio independently and also samples the video recorder when a camera is present", async () => {
  vi.useFakeTimers();
  const audio = { kind: "audio" }, video = { kind: "video" };
  class Stream {
    constructor(private tracks: Array<{ kind: string }>) {}
    getAudioTracks() { return this.tracks.filter(t => t.kind === "audio"); }
    getVideoTracks() { return this.tracks.filter(t => t.kind === "video"); }
  }
  const paths: string[] = [];
  class Recorder extends EventTarget {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus" || type === "video/webm;codecs=vp9,opus"; }
    state = "inactive";
    constructor(stream: Stream, opts: { mimeType: string }) { super(); paths.push(`${stream.getVideoTracks().length}:${opts.mimeType}`); }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; const event = new Event("dataavailable") as Event & { data: Blob }; event.data = new Blob(["data"]); this.dispatchEvent(event); this.dispatchEvent(new Event("stop")); }
  }
  vi.stubGlobal("MediaStream", Stream); vi.stubGlobal("MediaRecorder", Recorder);
  const pending = sampleRecordingPaths(new Stream([audio, video]) as unknown as MediaStream, { sampleMs: 500 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toEqual({ audio: "audio/webm;codecs=opus", video: "video/webm;codecs=vp9,opus" });
  expect(paths).toEqual(["0:audio/webm;codecs=opus", "1:video/webm;codecs=vp9,opus"]);
});

it("offers a guest call-only participation after a failed recording check", async () => {
  const { callOnlyAvailability } = await import("../src/lib/media/recording-preflight");
  const base = { role: "guest", sample: "failed", status: "live", hasStream: true, hasClock: true, joining: false, checks: [] } as const;
  expect(callOnlyAvailability(base)).toEqual({ offered: true, allowed: true });
  expect(callOnlyAvailability({ ...base, hasStream: false })).toEqual({ offered: true, allowed: false });
  expect(callOnlyAvailability({ ...base, hasClock: false })).toEqual({ offered: true, allowed: false });
  expect(callOnlyAvailability({ ...base, role: "host" })).toEqual({ offered: false, allowed: false });
  const solo = { ...base, solo: true };
  expect(callOnlyAvailability(solo)).toEqual({ offered: false, allowed: false });
  expect(callOnlyAvailability({ ...base, sample: "ready" })).toEqual({ offered: false, allowed: false });
  expect(callOnlyAvailability({ ...base, sample: "ready", checks: [{ id: "storage-api", tone: "danger" }] })).toEqual({ offered: true, allowed: true });
  expect(callOnlyAvailability({ ...base, checks: [{ id: "https", tone: "danger" }] })).toEqual({ offered: true, allowed: false });
});
