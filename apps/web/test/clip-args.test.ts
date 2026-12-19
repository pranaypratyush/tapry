import { expect, it } from "vitest";
import { clipArgs, shapedClipArgs } from "../src/server/clips";

const combined = "combined.mp4";
const out = "clip.mp4";
const startMs = 2_000;
const endMs = 5_500;

it.each([
  ["plain", () => clipArgs(combined, out, startMs, endMs, "video")],
  ["wide with captions", () => shapedClipArgs({ combined, out, startMs, endMs, people: [], shape: "wide", ass: "captions.ass" })],
  ["vertical", () => shapedClipArgs({ combined, out, startMs, endMs, people: ["camera.mp4"], shape: "vertical" })],
] as const)("requests the fast AAC coder for a %s video clip", (_variant, command) => {
  const args = command();
  expect(args.flatMap((arg, i) => arg === "-c:a" || arg === "-aac_coder" ? args.slice(i, i + 2) : []))
    .toEqual(["-c:a", "aac", "-aac_coder", "fast"]);
});
