import { expect, it, vi } from "vitest";
import { createApiHandlers } from "../src/server/api";
import type { Db } from "../src/server/db";
import { LiveHub, LiveService } from "../src/server/live";
import type { Services } from "../src/server/services";

it("removes listeners when SSE disconnects before the initial snapshot resolves", async () => {
  const hub = new LiveHub();
  const live = new LiveService({} as Db, { hub });
  vi.spyOn(live, "authenticate").mockResolvedValue({ id: "host", sessionId: "session", role: "host", producer: false, solo: false });
  const handlers = createApiHandlers(async () => ({ live }) as Services);
  for (let i = 0; i < 3; i++) {
    let finish!: (state: Awaited<ReturnType<typeof live.state>>) => void;
    vi.spyOn(live, "state").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const controller = new AbortController();
    const request = new Request("http://localhost/events", { signal: controller.signal });
    const response = await handlers.sessionEvents(request, { sessionId: "session" });
    expect(hub.listeners.get("session")?.size).toBe(1);
    controller.abort();
    expect(hub.listeners.has("session")).toBe(false);
    finish({} as Awaited<ReturnType<typeof live.state>>);
    expect(await response.text()).not.toContain("event: state");
  }
});
