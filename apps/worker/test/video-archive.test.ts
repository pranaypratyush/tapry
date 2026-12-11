import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/ffmpeg.js";
import { renderRecording, type PipelineOptions, type TrackInput } from "../src/pipeline.js";
import { archiveVideoArgs } from "../src/video-encoder.js";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const hasX265 = await Promise.all([
  run(ffmpeg, ["-hide_banner", "-encoders"]),
  run(ffprobe, ["-version"]),
]).then(([encoders]) => /\blibx265\b/.test(encoders), () => false);

it("uses the explicitly requested archive encoder and encoder-specific controls", () => {
  expect(archiveVideoArgs("libx265")).toEqual(["-c:v", "libx265", "-preset", "fast", "-crf", "24"]);
  expect(archiveVideoArgs("libx265", "high")).toEqual(["-c:v", "libx265", "-preset", "fast", "-crf", "18"]);
  for (const encoder of ["hevc_nvenc", "av1_nvenc"] as const) {
    expect(archiveVideoArgs(encoder, "high")).toEqual(["-c:v", encoder, "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "18", "-b:v", "0"]);
    expect(archiveVideoArgs(encoder)).toEqual([
      "-c:v", encoder, "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "24", "-b:v", "0",
    ]);
  }
});

describe.skipIf(!hasX265)("combined MKV companion", () => {
  let dir: string;
  let tracks: TrackInput[];
  const options = (name: string): PipelineOptions => ({
    ffmpeg, ffprobe, workDir: join(dir, name), durationMs: 1000, videoQuality: "720p", font: null, archiveEncoder: "libx265",
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tapry-archive-test-"));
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

  async function loggingEncoder(name: string, replaceArchiveWith?: string, shortenArchive = false, replaceAudio = false) {
    const log = join(dir, `${name}.jsonl`);
    const bin = join(dir, `${name}.cjs`);
    await writeFile(bin, `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const encoder = args.indexOf("libx265");
const replacement = ${JSON.stringify(replaceArchiveWith ?? "")};
if (encoder >= 0 && replacement) args[encoder] = replacement;
if (encoder >= 0 && ${replaceAudio}) { args[args.lastIndexOf("flac")] = "aac"; args.splice(args.lastIndexOf("-sample_fmt"), 2); }
if (encoder >= 0 && ${shortenArchive}) args[args.lastIndexOf("-t") + 1] = "0.4";
const result = spawnSync(${JSON.stringify(ffmpeg)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`);
    await chmod(bin, 0o755);
    const commands = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
    return { bin, commands };
  }

  async function inspectOutput(path: string) {
    const json = await run(ffprobe, ["-v", "error", "-show_entries",
      "stream=codec_name,sample_rate:format=format_name,duration", "-of", "json", path]);
    return JSON.parse(json) as { streams: Array<{ codec_name: string; sample_rate?: string }>; format: { format_name: string; duration: string } };
  }

  it("writes independently encoded H.264 MP4 and HEVC/AAC MKV from one composition", async () => {
    const { bin, commands } = await loggingEncoder("one-pass");
    const files = await renderRecording(tracks, { ...options("one-pass"), ffmpeg: bin });
    expect(files.map((file) => file.kind)).toEqual(["audio", "video", "combined", "archive"]);
    const [, , browser, archive] = files;
    expect(browser).toMatchObject({ fileName: "Combined.mp4", contentType: "video/mp4" });
    expect(archive).toMatchObject({ fileName: "Combined archive.mkv", contentType: "video/x-matroska", archiveEncoder: "libx265" });
    const composition = (await commands()).filter((args) => args.includes(browser!.path) || args.includes(archive!.path));
    expect(composition).toHaveLength(1);
    const graph = composition[0]![composition[0]!.indexOf("-filter_complex") + 1];
    expect(graph).toContain("split=2[v_browser][v_archive]");
    expect(graph).toContain("asplit=2[a_browser][a_archive]");
    expect(composition[0]!.at(-1)).toBe(archive!.path);
    const browserMedia = await inspectOutput(browser!.path);
    const archiveMedia = await inspectOutput(archive!.path);
    expect(browserMedia.streams.map((stream) => stream.codec_name)).toEqual(["h264", "aac"]);
    expect(archiveMedia.streams.map((stream) => stream.codec_name)).toEqual(["hevc", "aac"]);
    expect(archiveMedia.streams[1]!.sample_rate).toBe("48000");
    expect(archiveMedia.format.format_name).toContain("matroska");
    expect(Math.abs(Number(browserMedia.format.duration) - Number(archiveMedia.format.duration))).toBeLessThan(0.1);
    await run(ffmpeg, ["-v", "error", "-i", archive!.path, "-f", "null", "-"]);
  });

  it.each(["flac", "opus"] as const)("writes %s audio only in the archive", async (codec) => {
    const files = await renderRecording(tracks, { ...options(`audio-${codec}`), archiveAudio: codec });
    const browser = files.find((file) => file.kind === "combined")!;
    const archive = files.find((file) => file.kind === "archive")!;
    expect((await inspectOutput(browser.path)).streams.map((stream) => stream.codec_name)).toEqual(["h264", "aac"]);
    const media = await inspectOutput(archive.path);
    expect(media.streams.map((stream) => stream.codec_name)).toEqual(["hevc", codec]);
    expect(media.streams[1]!.sample_rate).toBe("48000");
    expect(Math.abs(Number(media.format.duration) - 1)).toBeLessThan(0.15);
    await run(ffmpeg, ["-v", "error", "-i", archive.path, "-f", "null", "-"]);
  });

  it("rejects a required archive when the encoder fails or silently emits another codec", async () => {
    const skipped: unknown[] = [];
    const unsupported = await loggingEncoder("archive-error", "unsupported_test_encoder");
    await expect(renderRecording(tracks, {
      ...options("archive-error"), ffmpeg: unsupported.bin, onSkipped: (track) => skipped.push(track),
    })).rejects.toThrow("exited with");
    const wrongCodec = await loggingEncoder("archive-wrong-codec", "libx264");
    await expect(renderRecording(tracks, { ...options("archive-wrong-codec"), ffmpeg: wrongCodec.bin }))
      .rejects.toThrow("Required combined HEVC video output could not be verified");
    const wrongAudio = await loggingEncoder("archive-wrong-audio", undefined, false, true);
    await expect(renderRecording(tracks, { ...options("archive-wrong-audio"), archiveAudio: "flac", ffmpeg: wrongAudio.bin }))
      .rejects.toThrow("Required combined HEVC video output could not be verified");
    const truncated = await loggingEncoder("archive-truncated", undefined, true);
    await expect(renderRecording(tracks, { ...options("archive-truncated"), ffmpeg: truncated.bin }))
      .rejects.toThrow("Required combined HEVC video output could not be verified");
    expect(skipped).toEqual([]);
  });

  it("retains audio-only outputs and rejects a requested archive when the only video is unreadable", async () => {
    const audio = await renderRecording([tracks[0]!], options("audio-only"));
    expect(audio.map((file) => file.kind)).toEqual(["audio", "combined"]);
    const broken = join(dir, "broken-video.mp4");
    await writeFile(broken, "invalid video stream");
    await expect(renderRecording([tracks[0]!, { ...tracks[1]!, rawPath: broken }], options("missing-video")))
      .rejects.toThrow("No readable video for the requested combined archive");
  });
});
