import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_FILTERS } from "@tapry/shared";
import { CancelledError, FfmpegError, withCancel } from "../src/ffmpeg.js";
import { canDirectCompose, renderRecording, type PipelineOptions, type TrackInput } from "../src/pipeline.js";

function media(command: string, args: string[]) {
  return execFileSync(command, args, { timeout: 20000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
const hasMedia = (() => {
  try { media("ffmpeg", ["-version"]); media("ffprobe", ["-version"]); return true; }
  catch { return false; }
})();
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "tapry-direct-"));
  directories.push(dir);
  const camera = join(dir, "camera.webm");
  const guest = join(dir, "guest.webm");
  const mic = join(dir, "mic.webm");
  media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=24:duration=1.5",
    "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", camera]);
  media("ffmpeg", ["-v", "error", "-i", camera, "-vf", "hflip", "-c:v", "libvpx-vp9", guest]);
  media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=701:sample_rate=48000:duration=1",
    "-c:a", "libopus", mic]);
  const tracks: TrackInput[] = [
    { trackId: "cam", participantId: "a", participantName: "Host", kind: "video", rawPath: camera, offsetMs: 0 },
    { trackId: "mic", participantId: "a", participantName: "Host", kind: "audio", rawPath: mic, offsetMs: 237 },
    { trackId: "guest", participantId: "b", participantName: "Guest", kind: "video", rawPath: guest, offsetMs: 0 },
  ];
  const opts: PipelineOptions = {
    ffmpeg: "ffmpeg", ffprobe: "ffprobe", workDir: dir, videoQuality: "720p", frameRate: "24",
    durationMs: 1500, nameLabels: false, font: null,
  };
  return { dir, tracks, opts };
}

async function wrapper(dir: string, mode: "normal" | "failure" | "cancel") {
  const executable = join(dir, "ffmpeg.cjs");
  const trace = join(dir, "argv.jsonl");
  const marker = join(dir, "real-outputs-written");
  await writeFile(executable, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + "\\n");
const result = spawnSync("ffmpeg", args, { stdio: "inherit" });
if (result.status !== 0) process.exit(2);
fs.writeFileSync(${JSON.stringify(marker)}, "ready");
${mode === "cancel" ? "setInterval(() => {}, 1000);" : `process.exit(${mode === "failure" ? 42 : 0});`}
`, { mode: 0o700 });
  return { executable, trace, marker };
}

async function argv(trace: string) {
  return (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
}

function inspect(path: string) {
  const probe = JSON.parse(media("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type",
    "-of", "json", path])) as { format: { duration: string }; streams: { codec_type: string }[] };
  return { duration: Number(probe.format.duration), streams: probe.streams.map((s) => s.codec_type) };
}

function measurements(args: string[]) {
  const result = spawnSync("ffmpeg", ["-hide_banner", ...args], { timeout: 10000, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || String(result.error));
  return result.stderr;
}

describe.skipIf(!hasMedia)("direct composition with ffmpeg", () => {
  it("keeps the 1968914 FFmpeg argv for audio-only and camera grid renders when off", async () => {
    const { dir, tracks, opts } = await fixture();
    const { executable, trace } = await wrapper(dir, "normal");
    vi.stubEnv("DIRECT_COMPOSITION", undefined);
    await renderRecording([tracks[1]!], { ...opts, ffmpeg: executable, workDir: join(dir, "audio") });
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    await renderRecording(tracks, { ...opts, ffmpeg: executable, workDir: join(dir, "grid") });
    const commands = await argv(trace);
    expect(commands).toHaveLength(6);
    const digest = (args: string[][]) => createHash("sha256").update(JSON.stringify(args).replaceAll(dir, "$fixture")).digest("hex");
    expect.soft(digest(commands.slice(0, 2))).toBe("fb59b4ac1c79f5ca5ccd8c6521b4d8cb722bc663dee92e1f95c417f7974fd724");
    expect(digest(commands.slice(2))).toBe("035d92bca6d82119b1339f8d447a9be8aa550bd847b578671161eee4aac7c828");
  }, 35000);

  it("admits continuous CPU camera grids and declines unsupported tracks, streams and options", async () => {
    const { tracks, opts } = await fixture();
    const [cam, mic, guest] = tracks as [TrackInput, TrackInput, TrackInput];
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    for (const config of [
      { videoEncoder: "h264_nvenc" }, { videoHwaccel: "cuda" }, { combinedLayout: "speaker" }, { logoPath: "logo" },
      { font: "font.ttf", nameLabels: true }, { loudness: { lufs: -16, truePeakDb: -1, maxBoostDb: 20 } },
      { audioFormat: "flac" }, { guestVideoOnly: true }, { videoQuality: "2160p" },
    ] as const) expect(await canDirectCompose(tracks, { ...opts, ...config }), JSON.stringify(config)).toBe(false);
    for (const [label, inputs] of [
      ["no camera", [mic]], ["audio-only tile", [mic, guest]], ["screen", [{ ...cam, kind: "screen" }, mic]],
      ["rejoin", [cam, mic, { ...guest, participantId: cam.participantId }]], ["gap", [{ ...cam, hasGaps: true }]],
      ["short track", [{ ...cam, endOffsetMs: 900 }]], ["effects", [{ ...cam, filters: NO_FILTERS }]],
      ["timeline effects", [{ ...cam, filterSpans: [{ fromMs: 0, toMs: 500, filters: NO_FILTERS }] }]],
      ["mask", [{ ...cam, mask: { rawPath: "mask", offsetMs: 0 } }]],
      ["timed masks", [{ ...cam, masks: [{ rawPath: "mask", offsetMs: 0 }] }]],
      ["shared original", [cam, { ...guest, rawPath: cam.rawPath }]],
      ["too many cameras", Array.from({ length: 5 }, (_, i) => ({ ...cam, trackId: String(i), participantId: String(i), rawPath: String(i) }))],
      ["wrong stream", [{ ...cam, rawPath: mic.rawPath }]], ["probe failure", [{ ...cam, rawPath: "absent.webm" }]],
    ] as const) expect(await canDirectCompose([...inputs], opts), label).toBe(false);
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    expect(await canDirectCompose(tracks, opts)).toBe(false);
  }, 25000);

  it("fans out each original once and preserves streams, timing and luma quality", async () => {
    const { dir, tracks, opts } = await fixture();
    const conventional = await renderRecording(tracks, { ...opts, workDir: join(dir, "reference") });
    const { executable, trace } = await wrapper(dir, "normal");
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const direct = await renderRecording(tracks, { ...opts, ffmpeg: executable });
    const [command] = await argv(trace);
    expect(await argv(trace)).toHaveLength(1);
    expect(command!.flatMap((arg, i) => arg === "-i" ? [command![i + 1]] : [])).toEqual(tracks.map((track) => track.rawPath));
    expect(command![command!.indexOf("-filter_complex") + 1]).toMatch(/split\[.*asplit\[/);
    expect(direct.map((file) => file.fileName)).toEqual(conventional.map((file) => file.fileName));
    for (const file of direct) {
      const { duration, streams } = inspect(file.path);
      expect(Math.abs(duration - 1.5)).toBeLessThanOrEqual(1 / 24);
      expect(streams).toEqual(file.kind === "combined" ? ["video", "audio"] : [file.kind]);
    }
    const a = direct.at(-1)!.path;
    const b = conventional.at(-1)!.path;
    const starts = [audioStart(a), audioStart(b)];
    expect(Math.abs(starts[0]! - starts[1]!)).toBeLessThanOrEqual(0.020);
    expect(Math.abs(starts[0]! - 0.237)).toBeLessThanOrEqual(0.020);
    const log = measurements(["-i", a, "-i", b, "-lavfi", "ssim", "-an", "-f", "null", "-"]);
    const luma = Number(/SSIM Y:([\d.]+)/.exec(log)?.[1]);
    console.info("Direct/reference combined audio start seconds", starts, "luma SSIM", luma);
    // Render qualification calls for a luma SSIM delta no greater than 0.005.
    expect(luma).toBeGreaterThanOrEqual(0.995);
  }, 45000);

  it.each(["failure", "cancel"] as const)("cleans real multi-output files on %s without touching prior exports", async (mode) => {
    const { dir, tracks, opts } = await fixture();
    const { executable, marker, trace } = await wrapper(dir, mode);
    const prior = join(dir, "combined.mp4");
    await writeFile(prior, "previous export");
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const controller = new AbortController();
    const result = withCancel(controller.signal, () => renderRecording(tracks, { ...opts, ffmpeg: executable }));
    const settled = result.catch((err: unknown) => err);
    try {
      await vi.waitFor(async () => expect(await readFile(marker, "utf8")).toBe("ready"), { timeout: 10000 });
      if (mode === "cancel") {
        const scratch = (await readdir(dir)).find((name) => name.startsWith("direct-"));
        expect(scratch).toBeDefined();
        expect(await readdir(join(dir, scratch!))).toHaveLength(4);
      }
    } finally {
      if (mode === "cancel") controller.abort();
      await settled;
    }
    expect(await settled).toBeInstanceOf(mode === "cancel" ? CancelledError : FfmpegError);
    const commands = await argv(trace);
    expect(commands).toHaveLength(1);
    const paths = commands[0]!.filter((arg) => arg.startsWith(join(dir, "direct-")));
    expect(paths).toHaveLength(4);
    for (const path of paths) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(dir)).filter((name) => name.startsWith("direct-"))).toEqual([]);
    expect(await readFile(prior, "utf8")).toBe("previous export");
  }, 35000);
});

function audioStart(path: string) {
  return Number(/silence_end: ([\d.]+)/.exec(measurements([
    "-i", path, "-af", "silencedetect=n=-45dB:d=0.05", "-vn", "-f", "null", "-",
  ]))?.[1]);
}
