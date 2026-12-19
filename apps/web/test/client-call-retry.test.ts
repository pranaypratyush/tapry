import type { SessionTicket } from "@tapry/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCall, type CallState } from "../src/lib/client/call";

const fake = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  statuses: [] as CallState["status"][],
  connect: vi.fn(),
  publish: vi.fn(),
  disconnected: [] as Array<() => void>,
  pictures: [] as Array<ReturnType<typeof vi.fn>>,
  sender: { getParameters: vi.fn(() => ({ encodings: [{}] })), setParameters: vi.fn(async () => {}) },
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
  RoomEvent: { Disconnected: "disconnected" },
  Track: { Source: { Camera: "camera", Microphone: "mic" } },
  LocalAudioTrack: class {},
  LocalVideoTrack: class { sender = fake.sender; },
  Room: class {
    state = "disconnected";
    remoteParticipants = new Map();
    localParticipant = {
      isSpeaking: false,
      publishTrack: async (_track: unknown, options: { source: string }) => fake.publish(options.source),
    };
    canPlaybackAudio = true;
    on(event: string | undefined, listener: () => void) {
      if (event === "disconnected") fake.disconnected.push(() => {
        this.state = "disconnected";
        listener();
      });
    }
    removeAllListeners() {}
    async connect() { this.state = "connected"; fake.connect(); }
    async disconnect() { this.state = "disconnected"; }
  },
}));

vi.mock("../src/lib/client/diag", () => ({
  deviceLine: () => "",
  diagFor: () => () => {},
  errorLine: String,
  isAppleWebKit: () => true,
  receivedVideoLine: async () => ({ line: "", decoded: 0 }),
  sentFrames: async () => null,
  sentVideoLine: async () => "",
}));
vi.mock("../src/lib/client/person-mask", () => ({ getPersonMask: () => null }));
vi.mock("../src/lib/client/filter-picture", () => ({
  canPreviewFilters: () => true,
  startFilteredTrack: () => {
    const stop = vi.fn();
    fake.pictures.push(stop);
    return { stop, setFilters: vi.fn(), track: {} };
  },
}));

const tokenResponse = () => Response.json({ enabled: true, url: "wss://test.local", token: "test" });

function startCall(stream: MediaStream) {
  useCall({ sessionId: "session", token: "ticket" } as SessionTicket, stream, true);
  const cleanup = fake.effects.map((effect) => effect());
  return () => { for (const dispose of cleanup.reverse()) dispose?.(); };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: { search: "" } });
  vi.stubGlobal("navigator", { userAgent: "Safari", maxTouchPoints: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fake.effects.length = 0;
  fake.statuses.length = 0;
  fake.connect.mockClear();
  fake.publish.mockReset();
  fake.disconnected.length = 0;
  fake.pictures.length = 0;
  fake.sender.getParameters.mockClear(); fake.sender.setParameters.mockClear();
});

it("keeps the second room and its picture when a stale publish rejects", async () => {
  let rejectFirst!: (err: Error) => void;
  const firstPublish = new Promise((_, reject) => { rejectFirst = reject; });
  fake.publish.mockReturnValueOnce(firstPublish);
  vi.stubGlobal("fetch", vi.fn(async () => tokenResponse()));
  const mic = { clone: () => ({ stop: vi.fn() }), enabled: true, readyState: "live" };
  const camera = Object.assign(new EventTarget(), {
    readyState: "live",
    getSettings: () => ({ width: 640, height: 360 }),
  });
  const stream = { getAudioTracks: () => [mic], getVideoTracks: () => [camera] } as unknown as MediaStream;
  const stop = startCall(stream);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.publish.mock.calls).toEqual([["mic"]]);
    fake.disconnected[0]!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.connect).toHaveBeenCalledTimes(2);
    expect(fake.statuses.at(-1)).toBe("connected");
    expect(fake.pictures).toHaveLength(1);

    rejectFirst(new Error("old room's pending publish failed"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fake.pictures[0]).not.toHaveBeenCalled();
    expect(fake.connect).toHaveBeenCalledTimes(2);
    expect(fake.statuses.at(-1)).toBe("connected");
  } finally {
    stop();
  }
});

it("stops a replacement mic clone that finishes publishing after the call rejoins", async () => {
  let completePublish!: () => void;
  const pendingPublish = new Promise<void>((resolve) => { completePublish = resolve; });
  fake.publish.mockReturnValueOnce(pendingPublish);
  vi.stubGlobal("fetch", vi.fn(async () => tokenResponse()));

  const oldClone = { readyState: "live", stop: vi.fn() };
  const newClone = { readyState: "live", stop: vi.fn() };
  const mic = {
    readyState: "live",
    enabled: true,
    clone: vi.fn(() => newClone).mockReturnValueOnce(oldClone),
    stop: vi.fn(),
  };
  let recovered = false;
  const stream = {
    getAudioTracks: () => recovered ? [mic] : [],
    getVideoTracks: () => [],
  } as unknown as MediaStream;
  const stop = startCall(stream);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.statuses.at(-1)).toBe("connected");
    expect(fake.publish).not.toHaveBeenCalled();

    recovered = true;
    fake.effects[1]!(); // Run the input effect for the changed capture.
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.publish.mock.calls).toEqual([["mic"]]);

    fake.disconnected[0]!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.statuses.at(-1)).toBe("connected");
    expect(fake.publish.mock.calls).toEqual([["mic"], ["mic"]]);
    expect(oldClone.stop).not.toHaveBeenCalled();

    completePublish();
    await vi.advanceTimersByTimeAsync(0);
    expect(oldClone.stop).toHaveBeenCalledTimes(1);
    expect(newClone.stop).not.toHaveBeenCalled();
    expect(mic.stop).not.toHaveBeenCalled();
  } finally {
    completePublish();
    stop();
  }
});

it("aborts a stalled call-token request and retries into a connected room", async () => {
  const aborted = vi.fn();
  const fetchToken = vi.fn(async (_url: string, _init: RequestInit) => tokenResponse()).mockImplementationOnce(
    async (_url, { signal }) => new Promise<Response>((_, reject) => {
      signal?.addEventListener("abort", () => {
        aborted();
        reject(signal.reason);
      });
    }),
  );
  vi.stubGlobal("fetch", fetchToken);
  const stop = startCall({ getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream);
  try {
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fake.connect).not.toHaveBeenCalled();
    expect(fetchToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(fetchToken).toHaveBeenCalledTimes(2);
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.statuses.at(-1)).toBe("connected");
  } finally {
    stop();
  }
});


it("applies capture load limits to the call sender without changing the source camera", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => tokenResponse()));
  const camera = Object.assign(new EventTarget(), {
    readyState: "live", enabled: true, stop: vi.fn(), applyConstraints: vi.fn(),
    getSettings: () => ({ width: 640, height: 360 }),
  });
  const stream = { getAudioTracks: () => [], getVideoTracks: () => [camera] } as unknown as MediaStream;
  const call = useCall({ sessionId: "session", token: "ticket" } as SessionTicket, stream, true);
  const cleanup = fake.effects.map(effect => effect());
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.statuses.at(-1)).toBe("connected");
    expect(await call.setCaptureLoad(1)).toBe(true);
    expect(fake.sender.setParameters).toHaveBeenCalledWith({ encodings: [{ maxFramerate: 12, maxBitrate: 300_000 }] });
    expect(camera.stop).not.toHaveBeenCalled();
    expect(camera.applyConstraints).not.toHaveBeenCalled();
  } finally { for (const dispose of cleanup.reverse()) dispose?.(); }
});
