import { expect, it, vi } from "vitest";
import type { Db } from "../src/server/db";
import { LiveHub, LiveService } from "../src/server/live";

it("removes listeners after repeated failed initial snapshots", async () => {
  const hub = new LiveHub();
  const live = new LiveService({ query: vi.fn().mockRejectedValue(new Error("database unavailable")) } as unknown as Db, { hub });
  for (let i = 0; i < 3; i++) {
    await expect(live.subscribe("session", () => {})).rejects.toThrow("database unavailable");
    expect(hub.listeners.has("session")).toBe(false);
  }
});

it("removes an aborted listener while the first snapshot is pending", async () => {
  const hub = new LiveHub();
  const live = new LiveService({} as Db, { hub });
  for (let i = 0; i < 3; i++) {
    let finish!: (value: Awaited<ReturnType<typeof live.state>>) => void;
    vi.spyOn(live, "state").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const controller = new AbortController();
    const listener = vi.fn();
    const pending = live.subscribe("session", listener, controller.signal);
    expect(hub.listeners.get("session")?.size).toBe(1);
    controller.abort();
    expect(hub.listeners.has("session")).toBe(false);
    finish({} as Awaited<ReturnType<typeof live.state>>);
    const unsubscribe = await pending;
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  }
});

it("preserves successful subscriptions until unsubscribed", async () => {
  const hub = new LiveHub();
  const live = new LiveService({} as Db, { hub });
  const snapshot = {} as Awaited<ReturnType<typeof live.state>>;
  vi.spyOn(live, "state").mockResolvedValue(snapshot);
  const listener = vi.fn();
  const unsubscribe = await live.subscribe("session", listener);
  expect(listener).toHaveBeenCalledWith(snapshot);
  expect(hub.listeners.get("session")?.size).toBe(1);
  unsubscribe();
  expect(hub.listeners.has("session")).toBe(false);
});

it("cleans up when the initial listener throws", async () => {
  const hub = new LiveHub();
  const live = new LiveService({} as Db, { hub });
  vi.spyOn(live, "state").mockResolvedValue({} as Awaited<ReturnType<typeof live.state>>);
  await expect(live.subscribe("session", () => { throw new Error("closed"); })).rejects.toThrow("closed");
  expect(hub.listeners.has("session")).toBe(false);
});
