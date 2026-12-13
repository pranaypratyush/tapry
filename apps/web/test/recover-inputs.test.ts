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
