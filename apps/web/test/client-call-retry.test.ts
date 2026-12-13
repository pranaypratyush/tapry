import type { SessionTicket } from "@tapry/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCall, type CallState } from "../src/lib/client/call";

const fake = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  statuses: [] as CallState["status"][],
  connect: vi.fn(),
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
  Track: { Source: {} },
  Room: class {
    state = "disconnected";
    remoteParticipants = new Map();
    localParticipant = { isSpeaking: false };
    canPlaybackAudio = true;
    on() {}
    removeAllListeners() {}
    async connect() { this.state = "connected"; fake.connect(); }
    async disconnect() { this.state = "disconnected"; }
  },
}));

vi.mock("../src/lib/client/diag", () => ({
  deviceLine: () => "",
  diagFor: () => () => {},
  errorLine: String,
  isAppleWebKit: () => false,
  receivedVideoLine: async () => ({ line: "", decoded: 0 }),
  sentFrames: async () => null,
  sentVideoLine: async () => "",
}));
vi.mock("../src/lib/client/person-mask", () => ({ getPersonMask: () => null }));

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
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fake.effects.length = 0;
  fake.statuses.length = 0;
  fake.connect.mockClear();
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
