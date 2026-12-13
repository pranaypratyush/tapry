import { afterEach, expect, it, vi } from "vitest";
import { useCall, type CallState } from "../src/lib/client/call";
import { NO_FILTERS, type SessionTicket } from "@tapry/shared";

const fake = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  publish: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  states: [] as CallState[],
  note: vi.fn(),
}));

vi.mock("react", () => ({
  useCallback: <T>(fn: T) => fn,
  useRef: <T>(current: T) => ({ current }),
  useEffect: (effect: () => void | (() => void)) => fake.effects.push(effect),
  useState: (initial: CallState) => {
    let state = initial;
    return [state, (next: CallState | ((previous: CallState) => CallState)) => {
      state = typeof next === "function" ? next(state) : next;
      fake.states.push(state);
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
  diagFor: () => fake.note,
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
  fake.states = [];
  fake.note.mockClear();
  fake.publish.mockClear();
  fake.connect.mockClear();
  fake.disconnect.mockClear();
});

it.each([
  { name: "without filters", filters: NO_FILTERS },
  { name: "with background blur", filters: { ...NO_FILTERS, background: "blur" as const } },
])("keeps the microphone published without cloning the Apple camera $name after canvas setup fails", async ({ filters }) => {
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
  vi.stubGlobal("CanvasRenderingContext2D", class {});
  const clone = { enabled: true, stop: vi.fn() };
  const mic = { enabled: true, readyState: "live", clone: () => clone };
  const cameraCopy = Object.assign(new EventTarget(), {
    readyState: "live",
    getSettings: () => ({ width: 640, height: 360 }),
    stop: vi.fn(),
  });
  const camera = Object.assign(new EventTarget(), {
    ...cameraCopy, stop: vi.fn(), clone: vi.fn(() => cameraCopy),
  });
  const stream = { getAudioTracks: () => [mic], getVideoTracks: () => [camera] } as unknown as MediaStream;
  useCall({ sessionId: "s", token: "test" } as SessionTicket, stream, true, filters);
  const cleanup = fake.effects.map((effect) => effect());
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.publish.mock.calls.map(([source]) => source)).toEqual(["microphone"]);
    expect(camera.clone).not.toHaveBeenCalled();
    expect(getContext).toHaveBeenCalledTimes(3);
    expect(micAlreadyPublished).toEqual([true, true, true]);
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(clone.stop).not.toHaveBeenCalled();
    expect(fake.states.map(({ status }) => status)).not.toContain("failed");
    expect(fake.states.at(-1)).toMatchObject({ status: "connected", cameraUnavailable: true });
    expect(fake.note).toHaveBeenCalledWith("call.video_given_up");
    expect(mounted.size).toBe(0);
    expect(camera.stop).not.toHaveBeenCalled();
  } finally {
    for (const release of cleanup.reverse()) release?.();
  }
});
