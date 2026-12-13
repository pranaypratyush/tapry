import { afterEach, expect, it, vi } from "vitest";
import { useCall, type CallState } from "../src/lib/client/call";
import { NO_FILTERS, type SessionTicket, type TrackFilters } from "@tapry/shared";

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

function startAppleCall(filters: TrackFilters) {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const mounted = new Set();
  const readingVideo = () => ({
    readyState: 0,
    style: {},
    setAttribute: vi.fn(),
    play: async () => {},
    pause: vi.fn(),
    remove() { mounted.delete(this); },
  });
  const micAlreadyPublished: boolean[] = [];
  const getContext = vi.fn((): { fillRect: () => void } | null => {
    micAlreadyPublished.push(fake.publish.mock.calls.some(([source]) => source === "microphone"));
    return null;
  });
  const canvasTrack = { enabled: true, stop: vi.fn() };
  const doc = Object.assign(new EventTarget(), {
    body: { appendChild: (element: unknown) => mounted.add(element) },
    createElement: (tag: string) => tag === "canvas"
      ? { getContext, captureStream: () => ({ getVideoTracks: () => [canvasTrack] }) }
      : readingVideo(),
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { location: { search: "" } });
  vi.stubGlobal("navigator", { userAgent: "Safari", maxTouchPoints: 1 });
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("CanvasRenderingContext2D", class {});
  vi.stubGlobal("HTMLVideoElement", class {});
  const clone = { enabled: true, stop: vi.fn() };
  const mic = { enabled: true, readyState: "live", clone: () => clone };
  const cameraCopy = Object.assign(new EventTarget(), {
    readyState: "live",
    getSettings: () => ({ width: 640, height: 360 }),
    stop: vi.fn(),
  });
  const camera = Object.assign(new EventTarget(), {
    ...cameraCopy, enabled: true, stop: vi.fn(), clone: vi.fn(() => cameraCopy),
  });
  const stream = { getAudioTracks: () => [mic], getVideoTracks: () => [camera] } as unknown as MediaStream;
  const call = useCall({ sessionId: "s", token: "test" } as SessionTicket, stream, true, filters);
  const cleanup = fake.effects.map((effect) => effect());
  return {
    call, camera, canvasTrack, clone, getContext, micAlreadyPublished, mounted,
    dispose: () => { for (const release of cleanup.reverse()) release?.(); },
  };
}

const blurFilters = { ...NO_FILTERS, background: "blur" as const };

it.each([
  { name: "without filters", filters: NO_FILTERS },
  { name: "with background blur", filters: blurFilters },
])("keeps the microphone published without cloning the Apple camera $name after canvas setup fails", async ({ filters }) => {
  const { camera, clone, getContext, micAlreadyPublished, mounted, dispose } = startAppleCall(filters);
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
    dispose();
  }
});

it.each([
  { name: "canvas recovers", recovers: true, attempts: 4, sources: ["microphone", "camera"] },
  { name: "canvas still fails", recovers: false, attempts: 6, sources: ["microphone"] },
])("retries Apple's drawn camera after the camera toggle when $name", async ({ recovers, attempts, sources }) => {
  const { call, camera, canvasTrack, clone, getContext, dispose } = startAppleCall(blurFilters);
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fake.states.at(-1)).toMatchObject({ status: "connected", cameraUnavailable: true });
    if (recovers) getContext.mockReturnValue({ fillRect: () => {} });

    await call.setCameraOff(true);
    expect(camera.enabled).toBe(false);
    expect(getContext).toHaveBeenCalledTimes(3);
    const retry = call.setCameraOff(false);
    await vi.advanceTimersByTimeAsync(6_000);
    await retry;

    expect(getContext).toHaveBeenCalledTimes(attempts);
    expect(camera.enabled).toBe(true);
    expect(camera.clone).not.toHaveBeenCalled();
    expect(camera.stop).not.toHaveBeenCalled();
    expect(clone.stop).not.toHaveBeenCalled();
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(fake.publish.mock.calls.map(([source]) => source)).toEqual(sources);
    if (recovers) expect(fake.publish.mock.calls[1]?.[1].mediaStreamTrack).toBe(canvasTrack);
    expect(fake.states.at(-1)).toMatchObject({ status: "connected", cameraUnavailable: !recovers });
  } finally {
    dispose();
  }
});
