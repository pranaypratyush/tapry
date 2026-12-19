import { afterEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({ effects: [] as Array<() => void | (() => void)> }));
vi.mock("react", () => ({
  useEffect: (fn: () => void | (() => void)) => fake.effects.push(fn),
  useRef: <T>(value: T) => ({ current: value }),
  useState: <T>(value: T) => [value, () => {}],
}));
vi.mock("@tapry/recorder", () => ({ checkStorage: async () => ({ ok: true }), pickMimeType: () => "audio/webm" }));
import { useQualityAlerts } from "../src/lib/client/quality";

afterEach(() => { vi.unstubAllGlobals(); fake.effects.length = 0; });

it("reports call-only status as recording unavailable to the host", () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response());
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  useQualityAlerts({ ticket: { sessionId: "s", token: "t" } as never, stream: { getAudioTracks: () => [] } as unknown as MediaStream,
    upload: null, micMuted: false, headphones: true, recorderError: null, clockOffsetMs: 0,
    callAudio: [], recordingId: null, active: true, recordingUnavailable: true });
  const cleanup = fake.effects.map(effect => effect());
  try {
    expect(fetch).toHaveBeenCalledOnce();
    const body = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
    expect(body.alerts).toContain("recording_unavailable");
  } finally { for (const stop of cleanup) stop?.(); }
});
