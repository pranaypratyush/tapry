import { expect, it, vi } from "vitest";
import { watchInputRecovery } from "../src/lib/media/recover-inputs";

class Input extends EventTarget {
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  stop = vi.fn();

  constructor(readonly kind: "audio" | "video") { super(); }

  end() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

it("backs off flapping inputs and gives each kind three reacquisitions per take", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  let tracks = [new Input("audio"), new Input("video")];
  const stream = {
    getTracks: () => [...tracks],
    removeTrack: (track: Input) => { tracks = tracks.filter((input) => input !== track); },
    addTrack: (track: Input) => { tracks.push(track); },
  } as unknown as MediaStream;
  const getUserMedia = vi.fn(async (request: MediaStreamConstraints) => {
    const track = new Input(request.audio ? "audio" : "video");
    return { getTracks: () => [track] };
  });
  const devices = Object.assign(new EventTarget(), { getUserMedia });
  const onReplacement = vi.fn();
  const onError = vi.fn();
  const current = (kind: Input["kind"]) => tracks.find((input) => input.kind === kind)!;
  const watchTake = (id: string) => watchInputRecovery(
    stream, devices as unknown as MediaDevices, { audio: true, video: true }, onReplacement, onError, id,
  );
  const retry = () => devices.dispatchEvent(new Event("devicechange"));
  let stop = watchTake("first");
  try {
    current("audio").enabled = false;
    current("audio").end();
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(current("audio").enabled).toBe(false);

    current("audio").end();
    retry();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    current("audio").end();
    retry();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(getUserMedia).toHaveBeenCalledTimes(3);

    current("audio").end();
    retry();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getUserMedia).toHaveBeenCalledTimes(3);
    expect(onReplacement).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("microphone") }));

    current("video").end();
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: false, video: true });
    expect(current("video").readyState).toBe("live");
    expect(current("audio").readyState).toBe("ended");

    stop();
    stop = watchTake("second");
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).toHaveBeenCalledTimes(5);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: true, video: false });
    expect(current("audio").readyState).toBe("live");
  } finally {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("recovers a device in the same take after repeated temporary acquisition failures", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  const original = new Input("video");
  let current: Input | undefined = original;
  const stream = {
    getTracks: () => current ? [current] : [],
    removeTrack: () => { current = undefined; },
    addTrack: (track: Input) => { current = track; },
  } as unknown as MediaStream;
  const replacement = new Input("video");
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [replacement] }));
  const unavailable = new DOMException("Camera busy", "NotReadableError");
  for (let i = 0; i < 6; i++) getUserMedia.mockRejectedValueOnce(unavailable);
  const devices = Object.assign(new EventTarget(), { getUserMedia });
  const onReplacement = vi.fn();
  const onError = vi.fn();
  const stop = watchInputRecovery(
    stream, devices as unknown as MediaDevices, { video: true }, onReplacement, onError, "same-take",
  );
  try {
    original.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    for (const [attempt, delay] of [3_000, 6_000, 12_000, 24_000, 30_000, 30_000].entries()) {
      devices.dispatchEvent(new Event("devicechange"));
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(getUserMedia).toHaveBeenCalledTimes(attempt + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(getUserMedia).toHaveBeenCalledTimes(attempt + 2);
    }
    expect(onError.mock.calls).toEqual(Array.from({ length: 6 }, () => [unavailable]));
    expect(onReplacement).toHaveBeenCalledTimes(1);
    expect(current).toBe(replacement);

    // A new interruption starts at the initial failure delay again.
    const next = new Input("video");
    getUserMedia.mockRejectedValueOnce(unavailable).mockResolvedValueOnce({ getTracks: () => [next] });
    replacement.end();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(getUserMedia).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(getUserMedia).toHaveBeenCalledTimes(8);
    await vi.advanceTimersByTimeAsync(1);
    expect(getUserMedia).toHaveBeenCalledTimes(9);
    expect(current).toBe(next);
    expect(onReplacement).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
