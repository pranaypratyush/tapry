import { afterEach, expect, it, vi } from "vitest";
import { useCall, type CallState } from "../src/lib/client/call";
import type { SessionTicket } from "@tapry/shared";

const fake = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  publish: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  statuses: [] as string[],
}));

vi.mock("react", () => ({
  useCallback: <T>(fn: T) => fn,
  useRef: <T>(current: T) => ({ current }),
  useEffect: (effect: () => void | (() => void)) => fake.effects.push(effect),
  useState: (initial: CallState) => {
    let state = initial;
    return [state, (next: CallState | ((previous: CallState) => CallState)) => {
      state = typeof next === "function" ? next(state) : next;
      fake.statuses.push(state.status);
    }];
  },
}));

vi.mock("livekit-client", () => ({
  ConnectionState: { Connected: "connected", Disconnected: "disconnected" },
  RoomEvent: {},
  Track: { Source: { Camera: "camera", Microphone: "microphone" } },
  LocalAudioTrack: class {},
  LocalVideoTrack: class {
    constructor(readonly mediaStreamTrack: MediaStreamTrack) {}
  },
  Room: class {
    state = "disconnected";
    remoteParticipants = new Map();
    canPlaybackAudio = true;
    localParticipant = {
      isSpeaking: false,
      publishTrack: async (track: unknown, options: { source: string }) => fake.publish(options.source, track),
    };
    on() {}
    removeAllListeners() {}
    async connect() { fake.connect(); this.state = "connected"; }
    async disconnect() { fake.disconnect(); this.state = "disconnected"; }
  },
}));

vi.mock("../src/lib/client/api", () => ({ apiFetch: async () => ({ enabled: true, url: "wss://test.local", token: "test" }) }));
vi.mock("../src/lib/client/diag", () => ({
  deviceLine: () => "",
  diagFor: () => () => {},
  errorLine: String,
  isAppleWebKit: () => true,
  receivedVideoLine: vi.fn(),
  sentFrames: async () => null,
  sentVideoLine: async () => "",
}));
vi.mock("../src/lib/client/person-mask", () => ({ getPersonMask: () => null }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fake.effects = [];
  fake.statuses = [];
  fake.publish.mockClear();
  fake.connect.mockClear();
  fake.disconnect.mockClear();
});

it("keeps the microphone published when the Apple camera canvas cannot initialize", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const mounted = new Set();
  const readingVideo = () => ({
    style: {},
    setAttribute: vi.fn(),
    play: async () => {},
    pause: vi.fn(),
    remove() { mounted.delete(this); },
  });
  const micAlreadyPublished: boolean[] = [];
  const getContext = vi.fn(() => {
    micAlreadyPublished.push(fake.publish.mock.calls.some(([source]) => source === "microphone"));
    return null;
  });
  const doc = Object.assign(new EventTarget(), {
    body: { appendChild: (element: unknown) => mounted.add(element) },
    createElement: (tag: string) => tag === "canvas" ? { getContext } : readingVideo(),
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { location: { search: "" } });
  vi.stubGlobal("navigator", { userAgent: "Safari", maxTouchPoints: 1 });
  vi.stubGlobal("MediaStream", class {});
  const clone = { enabled: true, stop: vi.fn() };
  const mic = { enabled: true, readyState: "live", clone: () => clone };
  const cameraCopy = Object.assign(new EventTarget(), {
    readyState: "live",
    getSettings: () => ({ width: 640, height: 360 }),
    stop: vi.fn(),
  });
  const camera = Object.assign(new EventTarget(), {
    ...cameraCopy, stop: vi.fn(), clone: () => cameraCopy,
  });
  const stream = { getAudioTracks: () => [mic], getVideoTracks: () => [camera] } as unknown as MediaStream;
  useCall({ sessionId: "s", token: "test" } as SessionTicket, stream, true);
  const cleanup = fake.effects.map((effect) => effect());
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(micAlreadyPublished).toEqual([true]);
    expect(fake.publish.mock.calls.map(([source]) => source)).toEqual(["microphone", "camera"]);
    expect(fake.publish.mock.calls[1]?.[1].mediaStreamTrack).toBe(cameraCopy);
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(fake.statuses).not.toContain("failed");
    expect(fake.statuses.at(-1)).toBe("connected");
    expect(mounted.size).toBe(0);
    expect(camera.stop).not.toHaveBeenCalled();
  } finally {
    for (const release of cleanup.reverse()) release?.();
  }
});
