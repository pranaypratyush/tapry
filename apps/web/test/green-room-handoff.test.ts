import { expect, it, vi } from "vitest";
import * as React from "react";

const f = vi.hoisted(() => {
  let resolve!: () => void;
  const request = new Promise<void>((r) => { resolve = r; });
  const track = { readyState: "live", stop() { this.readyState = "ended"; } };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  return { request, resolve: () => resolve(), track, stream, handOff: vi.fn(() => null) };
});
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, useState: (initial: unknown) => [initial === null ? { offsetMs: 0, rttMs: 1 } : initial, vi.fn()], useMemo: (fn: () => unknown) => fn(), useRef: (value: unknown) => ({ current: value }), useEffect: () => {} };
});
vi.mock("@/lib/i18n/client", () => ({ useT: () => ({ t: (s: string) => s }) }));
vi.mock("@tapry/recorder", () => ({ requestPersistentStorage: () => Promise.resolve(), checkStorage: vi.fn(), withDeadline: vi.fn() }));
vi.mock("@/lib/media/media", async (original) => ({ ...(await original<typeof import("../src/lib/media/media")>()), buildConstraints: () => ({}) }));
vi.mock("@/lib/client/api", () => ({ apiFetch: () => f.request }));
vi.mock("@/lib/client/filters", () => ({ useFilterPrefs: () => [{ filters: {}, mirror: false }, vi.fn()] }));
vi.mock("@/lib/client/person-mask", () => ({ useBackgroundBlur: () => ({}) }));
vi.mock("@/lib/media/hooks", () => ({ useStoredState: () => [{}, vi.fn()], useLocalMedia: () => ({ stream: f.stream, status: "live", handOff: f.handOff }), useDevices: () => ({ audioOutputs: [] }), useMicLevel: () => ({ state: "good" }) }));
vi.mock("../src/app/session/[sessionId]/filters-panel", () => ({ FiltersPanel: () => null, filtersOn: () => false, useFiltersPanel: () => ({ open: false }) }));
vi.mock("../src/app/session/[sessionId]/self-video", () => ({ SelfVideo: () => null }));

function findJoin(node: any): any {
  if (!node || typeof node !== "object") return;
  if (node.props?.variant === "record" && node.props?.onClick) return node;
  for (const child of [node.props?.children].flat(Infinity)) { const found = findJoin(child); if (found) return found; }
}

it("does not hand a stopped preview to the room after a device change during join", async () => {
  vi.stubGlobal("React", React);
  const { GreenRoom } = await import("../src/app/session/[sessionId]/green-room");
  const onJoin = vi.fn();
  const tree = GreenRoom({ ticket: { role: "host", sessionId: "session", token: "token", studio: { settings: {} } } as never, onJoin });
  const button = findJoin(tree);
  expect(button).toBeDefined();
  const joining = button.props.onClick();
  f.track.stop(); // the media hook stops its old preview when device constraints change
  f.resolve();
  await joining;
  expect(onJoin).not.toHaveBeenCalled();
});


it("joins with the live owned preview", async () => {
  vi.stubGlobal("React", React);
  f.track.readyState = "live";
  f.handOff.mockReturnValueOnce(f.stream as never);
  const { GreenRoom } = await import("../src/app/session/[sessionId]/green-room");
  const onJoin = vi.fn();
  const tree = GreenRoom({ ticket: { role: "host", sessionId: "session", token: "token", studio: { settings: {} } } as never, onJoin });
  await findJoin(tree).props.onClick();
  expect(f.handOff).toHaveBeenCalledWith(f.stream);
  expect(onJoin).toHaveBeenCalledWith(expect.objectContaining({ stream: f.stream }));
});
