import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cleanup: undefined as undefined | (() => void) }));
vi.mock("react", () => ({
  useState: (value: unknown) => [value, vi.fn()],
  useRef: (value: unknown) => ({ current: value }),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => () => void) => { state.cleanup = fn(); },
}));

afterEach(() => { state.cleanup?.(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("transfers only the expected stream while its tracks are live", async () => {
  vi.useFakeTimers();
  const track = { readyState: "live", stop() { this.readyState = "ended"; } };
  const stream = { getTracks: () => [track], getVideoTracks: () => [] } as unknown as MediaStream;
  const other = {} as MediaStream;
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) } });
  const { useLocalMedia } = await import("../src/lib/media/hooks");
  const media = useLocalMedia({ audio: true, video: false });
  await vi.advanceTimersByTimeAsync(60);
  expect(media.handOff(other)).toBeNull();
  expect(media.handOff(stream)).toBe(stream);
  state.cleanup?.();
  expect(track.readyState).toBe("live");
});

it("does not transfer an ended stream", async () => {
  vi.useFakeTimers();
  const track = { readyState: "live", stop() { this.readyState = "ended"; } };
  const stream = { getTracks: () => [track], getVideoTracks: () => [] } as unknown as MediaStream;
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) } });
  const { useLocalMedia } = await import("../src/lib/media/hooks");
  const media = useLocalMedia({ audio: true, video: false });
  await vi.advanceTimersByTimeAsync(60);
  track.stop();
  expect(media.handOff(stream)).toBeNull();
});
