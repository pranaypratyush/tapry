import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { settled } from "../src/components/recording-list";
import type { RecordingSummary } from "../src/server/processing";

const recording = (state: string) => ({ processing: "ready", transcript: "off", deferredGuestVideos: [{ state }] }) as unknown as RecordingSummary;

it("keeps the recording list polling while a guest is stopping", () => {
  expect(settled(recording("stopping"))).toBe(false);
  expect(settled(recording("cancelled"))).toBe(true);
});

it("keeps the recording page polling while a guest is stopping", () => {
  const page = readFileSync("src/app/recordings/[recordingId]/page.tsx", "utf8");
  const expression = [...page.matchAll(/<RefreshWhile active=\{([^\n]+)\} \/>/g)].map((match) => match[1]).find((value) => value?.includes("deferredGuestVideos"));
  expect(expression).toBeDefined();
  const active = new Function("r", `return (${expression});`) as (r: unknown) => boolean;
  expect(active(recording("stopping"))).toBe(true);
  expect(active(recording("cancelled"))).toBe(false);
});
