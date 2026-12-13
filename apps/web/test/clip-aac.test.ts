import { expect, it } from "vitest";
import { clipArgs, shapedClipArgs } from "../src/server/clips";

it("uses the fast native AAC coder in both MP4 clip paths", () => {
  const wide = clipArgs("recording.mp4", "clip.mp4", 0, 5_000, "video");
  const shaped = shapedClipArgs({
    combined: "recording.mp4", people: ["person.mp4"], out: "clip.mp4",
    startMs: 0, endMs: 5_000, shape: "vertical",
  });
  for (const args of [wide, shaped]) {
    const audio = args.indexOf("-c:a");
    expect(args.slice(audio, audio + 6)).toEqual(["-c:a", "aac", "-aac_coder", "fast", "-b:a", "192k"]);
  }
});
