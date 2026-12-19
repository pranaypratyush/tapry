import { afterEach, expect, it, vi } from "vitest";
import { sampleCameraCadence } from "../src/lib/media/capture-cadence";
import { CaptureHealth } from "../src/lib/client/capture-health";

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

it("warns and reduces call load after two fully stalled samples, releasing each clone", async () => {
  vi.useFakeTimers();
  const clone = { stop: vi.fn() };
  const cancel = vi.fn();
  const health = new CaptureHealth();
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = new ReadableStream({ cancel }); });
  const track = { clone: () => clone } as unknown as MediaStreamTrack;
  for (const level of [0, 1]) {
    const sample = sampleCameraCadence(track, { durationMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await sample;
    expect(result).toEqual({ fps: 0, width: null, height: null });
    expect(health.observe(result?.fps ?? null, 30)).toEqual({ low: true, level });
  }
  expect(clone.stop).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledTimes(2);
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

it("reports 30 fps at 1080p when the camera delivers 90 evenly spaced frames in three seconds", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const clone = { stop: vi.fn() };
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = new ReadableStream({ start(controller) {
    for (let n = 0; n < 90; n++) {
      setTimeout(() => controller.enqueue({
        timestamp: Math.round(n * 1_000_000 / 30), displayWidth: 1920, displayHeight: 1080, close() {},
      }), Math.round(n * 1000 / 30));
    }
  } }); });
  const result = sampleCameraCadence({ clone: () => clone } as unknown as MediaStreamTrack);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await result).toEqual({ fps: 30, width: 1920, height: 1080 });
});

it("reports an evenly spaced 1.5 fps from a track requested at 20 fps", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const clone = { stop: vi.fn() };
  vi.stubGlobal("MediaStreamTrackProcessor", class { readable = new ReadableStream({ start(controller) {
    for (let n = 0; n < 4; n++) {
      setTimeout(() => controller.enqueue({
        timestamp: Math.round(n * 1_000_000 / 1.5), displayWidth: 640, displayHeight: 480, close() {},
      }), 400 + Math.round(n * 1000 / 1.5));
    }
  } }); });
  const track = { clone: () => clone, getConstraints: () => ({ frameRate: { ideal: 20 } }) };
  const result = sampleCameraCadence(track as unknown as MediaStreamTrack);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await result).toEqual({ fps: 1.5, width: 640, height: 480 });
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
