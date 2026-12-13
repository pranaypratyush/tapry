import type { SessionState } from "@tapry/shared";
import { expect, it, vi } from "vitest";
import * as events from "../src/lib/client/session-events";
import type { Db } from "../src/server/db";
import { LiveService } from "../src/server/live";

it("ignores a stopped snapshot that finishes after the next recording has started", async () => {
  let releaseParticipants!: () => void;
  const firstParticipants = new Promise<void>((resolve) => { releaseParticipants = resolve; });
  let readingParticipants!: () => void;
  const firstReadPaused = new Promise<void>((resolve) => { readingParticipants = resolve; });
  let first = true;
  let active = false;
  const db = {
    async query(sql: string, params: unknown[]) {
      if (sql.includes("FROM sessions WHERE")) return [{ id: "session", studio_id: "studio", status: "open" }];
      if (sql.includes("FROM recordings WHERE")) {
        return active
          ? [{ id: "new", status: "recording", started_at: 1500, stopped_at: null }]
          : [{ id: "old", status: "stopped", started_at: 500, stopped_at: 1000 }];
      }
      if (sql.includes("FROM participants WHERE")) {
        if (first) {
          first = false;
          readingParticipants();
          await firstParticipants;
        }
        return [];
      }
      if (sql.includes("INSERT INTO recordings")) {
        active = true;
        return [{ id: params[0] }];
      }
      if (sql.includes("FROM tracks t")) return [];
      throw new Error(`Unexpected statement: ${sql}`);
    },
  } as unknown as Db;
  const live = new LiveService(db);
  const delivered: SessionState[] = [];
  const seen: SessionState[] = [];
  const encode = new TextEncoder();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let stopStream = () => {};
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
  }))));
  vi.useFakeTimers();
  const stop = events.followSession("session", "token", (state) => seen.push(state));
  try {
    const joining = live.subscribe("session", (state) => {
      delivered.push(state);
      stream.enqueue(encode.encode(`event: state\ndata: ${JSON.stringify(state)}\n\n`));
    });
    await firstReadPaused;
    const response = await live.startRecording({
      id: "host", sessionId: "session", role: "host", producer: false, solo: false,
    });
    releaseParticipants();
    stopStream = await joining;
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered.map((state) => state.recording?.id)).toEqual(["new", "old"]);
    expect(seen.map((state) => state.recording?.id)).toEqual(["new"]);

    const [recording, delayed] = delivered as [SessionState, SessionState];
    expect(recording.snapshot?.version).toBeGreaterThan(delayed.snapshot!.version);
    expect(events.latestSessionState(recording, delayed, "control")).toBe(recording);
    expect(events.latestSessionState(recording, response, "control")).toBe(response);
    const afterRestart = await new LiveService(db).state("session");
    expect(events.latestSessionState(response, afterRestart, "events")).toBe(afterRestart);
    expect(events.latestSessionState(afterRestart, response, "control")).toBe(afterRestart);
  } finally {
    releaseParticipants();
    stopStream();
    stop();
    stream.close();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
