import { afterEach, expect, it, vi } from "vitest";
import { sampleRecording } from "../src/lib/media/recording-preflight";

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

it("times out a recorder that never finishes stopping", async () => {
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
  await vi.advanceTimersByTimeAsync(4000);
  expect(await pending).toBeNull();
  expect(stopped).toHaveBeenCalledOnce();
});
