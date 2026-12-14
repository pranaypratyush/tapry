import { afterEach, expect, it, vi } from "vitest";
import { sampleCameraCadence } from "../src/lib/media/capture-cadence";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("measures delivered camera frames instead of the requested rate and releases only the clone", async () => {
  const closed = vi.fn();
  const clone = { stop: vi.fn() };
  const track = { clone: vi.fn(() => clone), stop: vi.fn(), getSettings: () => ({ frameRate: 30 }) };
  class Processor {
    readable = new ReadableStream({ start(controller) {
      for (const timestamp of [0, 500_000, 1_000_000]) controller.enqueue({ timestamp, displayWidth: 640, displayHeight: 480, close: closed });
      controller.close();
    } });
  }
  vi.stubGlobal("MediaStreamTrackProcessor", Processor);
  const result = await sampleCameraCadence(track as unknown as MediaStreamTrack);
  expect(result).toEqual({ fps: 2, width: 640, height: 480 });
  expect(closed).toHaveBeenCalledTimes(3);
  expect(clone.stop).toHaveBeenCalledOnce();
  expect(track.stop).not.toHaveBeenCalled();
});

it("reports unavailable without a frame processor and never touches the source", async () => {
  vi.stubGlobal("MediaStreamTrackProcessor", undefined);
  const track = { clone: vi.fn() };
  expect(await sampleCameraCadence(track as unknown as MediaStreamTrack)).toBeNull();
  expect(track.clone).not.toHaveBeenCalled();
});

it("stops a stalled sample at its deadline and releases the clone", async () => {
  vi.useFakeTimers();
  const clone = { stop: vi.fn() };
  const cancel = vi.fn();
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = new ReadableStream({ cancel }); });
  const result = sampleCameraCadence({ clone: () => clone } as unknown as MediaStreamTrack, { durationMs: 1000 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toBeNull();
  expect(clone.stop).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it("includes a stall after a short burst in the measured cadence", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const clone = { stop: vi.fn() };
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = new ReadableStream({ start(controller) {
    for (const timestamp of [0, 33_333]) controller.enqueue({ timestamp, displayWidth: 640, displayHeight: 480, close() {} });
  } }); });
  const result = sampleCameraCadence({ clone: () => clone } as unknown as MediaStreamTrack, { durationMs: 1000 });
  await vi.advanceTimersByTimeAsync(0);
  now = 1000;
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toEqual({ fps: 1, width: 640, height: 480 });
  expect(clone.stop).toHaveBeenCalledOnce();
});

it("cancels a sample when the owner goes away", async () => {
  const clone = { stop: vi.fn() };
  const cancel = vi.fn();
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = new ReadableStream({ cancel }); });
  const stop = new AbortController();
  const result = sampleCameraCadence({ clone: () => clone } as unknown as MediaStreamTrack, { signal: stop.signal });
  stop.abort();
  expect(await result).toBeNull();
  expect(cancel).toHaveBeenCalledOnce();
  expect(clone.stop).toHaveBeenCalledOnce();
});

it("does not report a cadence when decoded frame dimensions are unavailable", async () => {
  const clone = { stop: vi.fn() };
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = new ReadableStream({ start(controller) {
    for (const timestamp of [0, 500_000]) controller.enqueue({ timestamp, displayWidth: NaN, displayHeight: 480, close() {} });
    controller.close();
  } }); });
  const result = await sampleCameraCadence({ clone: () => clone } as unknown as MediaStreamTrack);
  expect(result).toBeNull();
  expect(clone.stop).toHaveBeenCalledOnce();
});
