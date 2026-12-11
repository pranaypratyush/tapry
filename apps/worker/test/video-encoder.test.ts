import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CancelledError, run, withCancel } from "../src/ffmpeg.js";
import { renderRecording, type PipelineOptions, type TrackInput } from "../src/pipeline.js";
import type { VideoEncoderResult } from "../src/video-encoder.js";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const hasFfmpeg = [ffmpeg, ffprobe].every((binary) => {
  try {
    execFileSync(binary, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

describe.skipIf(!hasFfmpeg)("H.264 pipeline encoder selection", () => {
  let dir: string;
  let tracks: TrackInput[];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tapry-encoder-test-"));
    const rawPath = join(dir, "camera.mp4");
    await run(ffmpeg, [
      "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000",
      "-t", "1", "-c:v", "libx264", "-c:a", "aac", rawPath,
    ]);
    const participant = { participantId: "sam", participantName: "Sam", rawPath, offsetMs: 0 };
    tracks = [
      { ...participant, trackId: "mic", kind: "audio" },
      { ...participant, trackId: "camera", kind: "video" },
    ];
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function fixture(name: string, failOn: "probe" | "combined" | "piece" | "decode" | null = null) {
    const log = join(dir, `${name}.jsonl`);
    const bin = join(dir, `${name}.cjs`);
    // GPU availability and device failure are inputs to this fixture. All output files are
    // encoded by the real CPU encoder, including simulated successful hardware stages.
    await writeFile(bin, `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const encoder = args.indexOf("h264_nvenc");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args.includes("-hwaccel")) {
  if (${JSON.stringify(failOn)} === "decode") process.exit(1);
  args.splice(args.indexOf("-hwaccel"), 2);
}
if (encoder >= 0) {
  const failure = ${JSON.stringify(failOn)};
  const target = args.at(-1);
  if ((failure === "probe" && target === "-") ||
      (failure === "combined" && target.endsWith("/combined.mp4")) ||
      (failure === "piece" && target.endsWith("/camera.part.mp4"))) {
    process.stderr.write("NVENC device unavailable in test fixture\\n");
    process.exit(1);
  }
  args[encoder] = "libx264";
  args.splice(encoder + 1, 10, "-preset", "veryfast", "-crf", "20");
}
const result = spawnSync(${JSON.stringify(ffmpeg)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`);
    await chmod(bin, 0o755);
    const encoders: VideoEncoderResult[] = [];
    const skipped: unknown[] = [];
    const opts: PipelineOptions = {
      ffmpeg: bin, ffprobe, workDir: join(dir, name), durationMs: 1000, videoQuality: "720p", font: null,
      onVideoEncoder: (encoder) => encoders.push(encoder), onSkipped: (s) => skipped.push(s),
    };
    const commands = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
    return { opts, encoders, skipped, commands };
  }

  async function expectPlayableVideo(path: string) {
    const codec = await run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", path]);
    expect(codec.trim()).toBe("h264");
    await run(ffmpeg, ["-v", "error", "-i", path, "-f", "null", "-"]);
  }

  it("retains the established CPU arguments and produces playable H.264 by default", async () => {
    const { opts, encoders, commands } = await fixture("cpu");
    const outputs = await renderRecording(tracks, opts);
    expect(outputs.map((output) => output.kind)).toEqual(["audio", "video", "combined"]);
    expect(encoders).toEqual([{ requested: "libx264", actual: "libx264" }]);
    const encoded = (await commands()).filter((args) => args.includes("-c:v"));
    expect(encoded.map((args) => args.slice(args.indexOf("-c:v"), args.indexOf("-r")))).toEqual([
      ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-maxrate", "4000000", "-bufsize", "8000000"],
      ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"],
    ]);
    await expectPlayableVideo(outputs[2]!.path);
  });

  it("actually probes a frame and selects CPU when the encoder cannot open", async () => {
    const { opts, encoders, skipped, commands } = await fixture("probe-failure", "probe");
    const outputs = await renderRecording(tracks, { ...opts, videoEncoder: "h264_nvenc" });
    const calls = await commands();
    expect(calls.filter((args) => args.includes("h264_nvenc"))).toEqual([calls[0]]);
    expect(calls[0]).toEqual(expect.arrayContaining(["lavfi", "color=size=1280x720:rate=30", "-frames:v", "1", "h264_nvenc"]));
    expect(encoders).toEqual([{ requested: "h264_nvenc", actual: "libx264", fallback: "probe_failed" }]);
    expect(outputs.map((output) => output.kind)).toEqual(["audio", "video", "combined"]);
    expect(skipped).toEqual([]);
    await expectPlayableVideo(outputs[2]!.path);
  });

  it("restarts the entire render on CPU if a later hardware encode fails", async () => {
    const { opts, encoders, skipped, commands } = await fixture("device-loss", "combined");
    const outputs = await renderRecording(tracks, { ...opts, videoEncoder: "h264_nvenc" });
    const calls = await commands();
    const videoOutputs = calls.filter((args) => args.at(-1)?.endsWith(".mp4") && args.includes("-c:v"));
    expect(videoOutputs.map((args) => [args[args.indexOf("-c:v") + 1], args.at(-1)?.split("/").at(-1)])).toEqual([
      ["h264_nvenc", "camera.mp4"], ["h264_nvenc", "combined.mp4"], ["libx264", "camera.mp4"], ["libx264", "combined.mp4"],
    ]);
    expect(encoders).toEqual([{ requested: "h264_nvenc", actual: "libx264", fallback: "encode_failed" }]);
    expect(outputs.map((output) => output.kind)).toEqual(["audio", "video", "combined"]);
    expect(skipped).toEqual([]);
    expect((await readdir(opts.workDir)).some((name) => name.startsWith("nvenc-"))).toBe(false);
    await expectPlayableVideo(outputs[1]!.path);
    await expectPlayableVideo(outputs[2]!.path);
  });

  it("uses NVENC for rejoined pieces and their joined export", async () => {
    const { opts, encoders, commands } = await fixture("joined");
    const rejoin = { ...tracks[1]!, trackId: "camera-rejoin", offsetMs: 1000 };
    const outputs = await renderRecording([...tracks, rejoin], { ...opts, durationMs: 2000, videoEncoder: "h264_nvenc" });
    const outputFiles = (await commands()).filter((args) => args.at(-1)?.endsWith(".mp4") && args.includes("-c:v"));
    expect(outputFiles.map((args) => [args[args.indexOf("-c:v") + 1], args.at(-1)?.split("/").at(-1)])).toEqual([
      ["h264_nvenc", "camera.part.mp4"], ["h264_nvenc", "camera-rejoin.part.mp4"], ["h264_nvenc", "camera.mp4"], ["h264_nvenc", "combined.mp4"],
    ]);
    expect(outputFiles[0]).toEqual(expect.arrayContaining(["-cq", "16", "-f", "mov", "-c:a", "pcm_s16le"]));
    expect(outputFiles[2]).toEqual(expect.arrayContaining(["-cq", "20", "-rc", "vbr", "-maxrate", "4000000"]));
    expect(outputFiles[2]).not.toContain("-crf");
    expect(encoders).toEqual([{ requested: "h264_nvenc", actual: "h264_nvenc" }]);
    await expectPlayableVideo(outputs[1]!.path);
    await expectPlayableVideo(outputs[2]!.path);
  });

  it("restarts on CPU when a rejoin piece hardware encode fails", async () => {
    const { opts, encoders, skipped, commands } = await fixture("piece-failure", "piece");
    const rejoin = { ...tracks[1]!, trackId: "camera-rejoin", offsetMs: 1000 };
    const outputs = await renderRecording([...tracks, rejoin], { ...opts, durationMs: 2000, videoEncoder: "h264_nvenc" });
    expect(encoders).toEqual([{ requested: "h264_nvenc", actual: "libx264", fallback: "encode_failed" }]);
    expect(skipped).toEqual([]);
    expect((await readdir(opts.workDir)).some((name) => name.startsWith("nvenc-"))).toBe(false);
    const pieces = (await commands()).filter((args) => args.at(-1)?.endsWith("camera.part.mp4"));
    expect(pieces.map((args) => args[args.indexOf("-c:v") + 1])).toEqual(["h264_nvenc", "libx264"]);
    expect(pieces[1]).toEqual(expect.arrayContaining(["-crf", "16", "-c:a", "pcm_s16le"]));
    await expectPlayableVideo(outputs[1]!.path);
  });

  it("uses the effective encoder for a screen piece", async () => {
    const { opts, commands } = await fixture("screen-piece");
    const screen = { ...tracks[1]!, trackId: "screen", kind: "screen" as const, offsetMs: 500, endOffsetMs: 1500 };
    const outputs = await renderRecording([...tracks, screen], { ...opts, durationMs: 2000, videoEncoder: "h264_nvenc" });
    const piece = (await commands()).find((args) => args.at(-1)?.endsWith("screen.part.mp4"));
    expect(piece).toEqual(expect.arrayContaining(["h264_nvenc", "-cq", "16", "-f", "mov"]));
    expect(outputs.find((output) => output.kind === "screen")?.intervals).toEqual([[0.5, 1.5]]);
  });

  it("retries failed CUDA decode with the selected encoder and produces playable output", async () => {
    const { opts, encoders, commands } = await fixture("decode-failure", "decode");
    const outputs = await renderRecording(tracks, { ...opts, videoEncoder: "h264_nvenc", videoHwaccel: "cuda" });
    const calls = (await commands()).filter((args) => args.at(-1)?.endsWith("/combined.mp4"));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(expect.arrayContaining(["-hwaccel", "cuda", "h264_nvenc"]));
    expect(calls[1]).not.toContain("-hwaccel");
    expect(calls[1]).toContain("h264_nvenc");
    expect(calls[0]!.slice(calls[0]!.indexOf("-filter_complex_script"))).toEqual(calls[1]!.slice(calls[1]!.indexOf("-filter_complex_script")));
    expect(encoders).toEqual([{ requested: "h264_nvenc", actual: "h264_nvenc" }]);
    await expectPlayableVideo(outputs[2]!.path);
  });

  it("leaves audio-only jobs on the audio path and does not fall back on cancellation", async () => {
    const { opts, encoders, commands } = await fixture("audio");
    const outputs = await renderRecording([tracks[0]!], { ...opts, videoEncoder: "h264_nvenc" });
    expect(outputs.map((output) => output.contentType)).toEqual(["audio/wav", "audio/wav"]);
    expect(encoders).toEqual([]);
    const before = await commands();
    expect(before.some((args) => args.includes("h264_nvenc"))).toBe(false);
    const controller = new AbortController();
    controller.abort();
    await expect(withCancel(controller.signal, () => renderRecording(tracks, { ...opts, videoEncoder: "h264_nvenc" }))).rejects.toBeInstanceOf(CancelledError);
    expect(await commands()).toEqual(before);
  });
});
