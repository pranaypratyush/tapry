import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_FILTERS } from "@tapry/shared";
import { CancelledError, withCancel } from "../src/ffmpeg.js";
import { canDirectCompose, findFont, renderRecording, type OutputFile, type PipelineOptions, type TrackInput } from "../src/pipeline.js";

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
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(cameraSize = "160x90") {
  const dir = await mkdtemp(join(tmpdir(), "tapry-direct-"));
  directories.push(dir);
  const camera = join(dir, "camera.webm");
  const guest = join(dir, "guest.webm");
  const mic = join(dir, "mic.webm");
  media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc=size=${cameraSize}:rate=24:duration=1.5`,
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

async function wrapper(dir: string, mode: "normal" | "failure" | "cancel", captureReport = false) {
  const executable = join(dir, "ffmpeg.cjs");
  const trace = join(dir, "argv.jsonl");
  const marker = join(dir, "real-outputs-written");
  const report = join(dir, "ffmpeg-report.log");
  await writeFile(executable, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + "\\n");
if (${captureReport}) process.env.FFREPORT = ${JSON.stringify(`file=${report}:level=40`)};
const result = spawnSync("ffmpeg", args, { stdio: "inherit" });
if (result.status !== 0) process.exit(2);
if (args.some((arg) => arg.startsWith(${JSON.stringify(join(dir, "direct-"))}))) {
  fs.writeFileSync(${JSON.stringify(marker)}, "ready");
  ${mode === "cancel" ? "setInterval(() => {}, 1000);" : `process.exit(${mode === "failure" ? 42 : 0});`}
}
`, { mode: 0o700 });
  return { executable, trace, marker, report };
}

async function argv(trace: string) {
  return (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
}

function inspect(path: string) {
  const probe = JSON.parse(media("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "format=duration:stream=codec_type,width,height,nb_read_frames",
    "-of", "json", path])) as { format: { duration: string }; streams: { codec_type: string; width?: number; height?: number; nb_read_frames: string }[] };
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  return { duration: Number(probe.format.duration), streams: probe.streams.map((s) => s.codec_type),
    size: video && [video.width, video.height], frames: probe.streams.map((stream) => Number(stream.nb_read_frames)) };
}

function measurements(args: string[]) {
  const result = spawnSync("ffmpeg", ["-hide_banner", ...args], { timeout: 10000, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || String(result.error));
  return result.stderr;
}

async function sourceReferences(dir: string, tracks: TrackInput[], font?: string) {
  const cameras = tracks.filter((track) => track.kind === "video").map((track) => {
    const path = join(dir, `reference-${track.trackId}.mkv`);
    media("ffmpeg", ["-v", "error", "-i", track.rawPath, "-vf", "fps=24,scale=-2:720,format=yuv420p",
      "-an", "-c:v", "ffv1", path]);
    return path;
  });
  const tiles = await Promise.all(tracks.filter((track) => track.kind === "video").map(async (track, i) => {
    let label = "";
    if (font) {
      const text = join(dir, `reference-label-${i}.txt`);
      await writeFile(text, track.participantName);
      label = `,drawtext=fontfile='${font}':textfile='${text}':expansion=none:fontcolor=white:fontsize=18:box=1:boxcolor=black@0.42:boxborderw=9:x=25:y=h-th-25`;
    }
    return `[${i}:v]scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2:color=0x202020,setsar=1${label}[tile${i}]`;
  }));
  const grid = join(dir, "reference-grid.mkv");
  media("ffmpeg", ["-v", "error", ...cameras.flatMap((path) => ["-i", path]), "-filter_complex",
    `${tiles.join(";")};[tile0][tile1]hstack,pad=1920:1080:0:270:black`,
    "-an", "-c:v", "ffv1", grid]);
  return [...cameras, grid];
}

function lumaSsim(output: string, reference: string) {
  const log = measurements(["-i", output, "-i", reference, "-lavfi", "ssim", "-an", "-f", "null", "-"]);
  return Number(/SSIM Y:([\d.]+)/.exec(log)?.[1]);
}

function outputContract(outputs: OutputFile[]) {
  return outputs.map(({ path, ...file }) => ({ ...file, media: inspect(path) }));
}

async function damagePackets(path: string) {
  const { packets } = JSON.parse(media("ffprobe", ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "packet=pos,size", "-of", "json", path])) as { packets: { pos: string; size: string }[] };
  const original = await readFile(path);
  // Skip container headers and packet framing. Offsets vary with libvpx builds.
  for (const offset of [16, 17, 15, 14, 12, 10, 8, 18, 20, 24]) {
    const damaged = Buffer.from(original);
    for (const i of [4, 12, 20]) {
      const { pos, size } = packets[i]!;
      expect(Number(size)).toBeGreaterThan(offset + 32);
      const start = Number(pos) + offset;
      damaged.fill(255, start, start + 32);
    }
    await writeFile(path, damaged);
    const args = ["-v", "error", "-i", path, "-f", "null", "-"];
    const loose = spawnSync("ffmpeg", args, { timeout: 10000, encoding: "utf8" });
    if (loose.status === 0 && /decod|invalid data/i.test(loose.stderr)) {
      const strict = spawnSync("ffmpeg", ["-xerror", ...args], { timeout: 10000, encoding: "utf8" });
      if (strict.status !== null && strict.status !== 0) return;
    }
  }
  throw new Error("Fixture did not produce a recoverable VP9 decode error");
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
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const gapped = tracks.map((track) => track.kind === "video" ? { ...track, hasGaps: true } : track);
    await renderRecording(gapped, { ...opts, ffmpeg: executable, workDir: join(dir, "grid") });
    expect((await argv(trace)).slice(6)).toEqual(commands.slice(2));
  }, 35000);

  it("admits continuous CPU camera grids and declines unsupported tracks, streams and options", async () => {
    const { dir, tracks, opts } = await fixture();
    const [cam, mic, guest] = tracks as [TrackInput, TrackInput, TrackInput];
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    for (const config of [
      { videoEncoder: "h264_nvenc" }, { videoHwaccel: "cuda" }, { combinedLayout: "speaker" }, { logoPath: "logo" },
      { loudness: { lufs: -16, truePeakDb: -1, maxBoostDb: 20 } },
      { audioFormat: "flac" }, { guestVideoOnly: true }, { videoQuality: "2160p" },
    ] as const) expect(await canDirectCompose(tracks, { ...opts, ...config }), JSON.stringify(config)).toBe(false);
    const embedded = join(dir, "embedded-audio.webm");
    media("ffmpeg", ["-v", "error", "-i", cam.rawPath, "-i", mic.rawPath, "-c", "copy", embedded]);
    const unsupported: [string, TrackInput[]][] = [
      ["no camera", [mic]], ["audio-only tile", [mic, guest]], ["screen", [{ ...cam, kind: "screen" }, mic]],
      ["rejoin", [cam, mic, { ...guest, participantId: cam.participantId }]], ["gap", [{ ...cam, hasGaps: true }]],
      ["short track", [{ ...cam, endOffsetMs: 900 }]], ["effects", [{ ...cam, filters: NO_FILTERS }]],
      ["timeline effects", [{ ...cam, filterSpans: [{ fromMs: 0, toMs: 500, filters: NO_FILTERS }] }]],
      ["mask", [{ ...cam, mask: { rawPath: "mask", offsetMs: 0 } }]],
      ["timed masks", [{ ...cam, masks: [{ rawPath: "mask", offsetMs: 0 }] }]],
      ["shared original", [cam, { ...guest, rawPath: cam.rawPath }]],
      ["too many cameras", Array.from({ length: 5 }, (_, i) => ({ ...cam, trackId: String(i), participantId: String(i), rawPath: String(i) }))],
      ["wrong stream", [{ ...cam, rawPath: mic.rawPath }]], ["embedded audio", [{ ...cam, rawPath: embedded }]],
      ["probe failure", [{ ...cam, rawPath: "absent.webm" }]],
    ];
    for (const [label, inputs] of unsupported) expect(await canDirectCompose(inputs, opts), label).toBe(false);
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    expect(await canDirectCompose(tracks, opts)).toBe(false);
  }, 25000);

  it.each(["plain", "labelled"] as const)("fans out each original once and preserves streams, timing and luma quality (%s)", async (shape) => {
    const labelled = shape === "labelled";
    const { dir, tracks, opts } = await fixture(labelled ? "80x90" : undefined);
    const font = labelled ? await findFont() : undefined;
    if (labelled) {
      expect(font, "a font for drawtext").toBeTruthy();
      tracks[2]!.participantName = "Zoë: 100% ' \\";
      opts.font = undefined;
      opts.nameLabels = undefined;
    }
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...opts, workDir: join(dir, "reference") });
    const { executable, trace, report } = await wrapper(dir, "normal", labelled);
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const direct = await renderRecording(tracks, { ...opts, ffmpeg: executable });
    const [command] = await argv(trace);
    expect(await argv(trace)).toHaveLength(1);
    expect(command!.flatMap((arg, i) => arg === "-i" ? [command![i + 1]] : [])).toEqual(tracks.map((track) => track.rawPath));
    const graph = command![command!.indexOf("-filter_complex") + 1]!;
    expect(graph).toMatch(/split\[.*asplit\[/);
    const scaleChains = graph.split(";").filter((chain) => chain.includes("scale="));
    expect(scaleChains).toHaveLength(4);
    for (const [tile, input] of [0, 2].entries()) {
      expect(graph.match(new RegExp(`\\[${input}:v\\]`, "g"))).toHaveLength(1);
      expect(scaleChains[tile * 2]).toContain(`scale=-2:720,format=yuv420p,trim=duration=1.500,split[v${input}][tile${input}]`);
      expect(scaleChains[tile * 2 + 1]).toMatch(new RegExp(`^\\[tile${input}\\]scale=960:540:`));
      expect(scaleChains[tile * 2 + 1]!.includes(",drawtext=")).toBe(labelled);
    }
    expect(graph.match(/scale=/g)).toHaveLength(4);
    expect(graph.match(/drawtext=/g) ?? []).toHaveLength(labelled ? 2 : 0);
    expect.soft(graph).toContain("xstack=inputs=2:layout=0_0|960_0:fill=black,pad=1920:1080:0:270:black[canvas]");
    expect.soft(graph).not.toContain("overlay=");
    const decoderThreads = command!.flatMap((arg, i) => arg === "-threads" ? [command!.slice(i + 1, i + 4)] : []);
    expect.soft(decoderThreads).toEqual(tracks.filter((track) => track.kind === "video").map((track) => ["4", "-i", track.rawPath]));
    expect.soft(command!.flatMap((arg, i) => arg === "-threads:v" ? [command![i + 1]] : [])).toEqual(["6", "6", "6"]);
    expect(direct.map((file) => file.fileName)).toEqual(conventional.map((file) => file.fileName));
    const metadata = direct.map((file) => inspect(file.path));
    expect(metadata).toEqual(conventional.map((file) => inspect(file.path)));
    for (const [i, file] of direct.entries()) {
      const { duration, streams, size, frames } = metadata[i]!;
      expect(Math.abs(duration - 1.5)).toBeLessThanOrEqual(1 / 24);
      expect(streams).toEqual(file.kind === "combined" ? ["video", "audio"] : [file.kind]);
      expect(size).toEqual(file.kind === "combined" ? [1920, 1080] : file.kind === "video" ? [labelled ? 640 : 1280, 720] : undefined);
      expect(frames.every((count) => Number.isInteger(count) && count > 0)).toBe(true);
      if (file.kind !== "audio") expect(frames[0]).toBe(36);
    }
    const a = direct.at(-1)!.path;
    const b = conventional.at(-1)!.path;
    const starts = [audioStart(a), audioStart(b)];
    const wavStarts = [audioStart(direct[1]!.path), audioStart(conventional[1]!.path)];
    for (const [candidate, reference] of [starts, wavStarts]) {
      expect(Math.abs(candidate! - reference!)).toBeLessThanOrEqual(0.020);
      expect(Math.abs(candidate! - 0.237)).toBeLessThanOrEqual(0.020);
    }
    const references = await sourceReferences(dir, tracks, font ?? undefined);
    const videos = direct.filter((file) => file.kind !== "audio");
    expect(videos).toHaveLength(references.length);
    for (const [i, file] of videos.entries()) {
      const old = conventional.find((output) => output.fileName === file.fileName)!;
      const baseline = lumaSsim(old.path, references[i]!);
      const candidate = lumaSsim(file.path, references[i]!);
      console.info("Source luma SSIM", file.fileName, { baseline, candidate, delta: candidate - baseline });
      expect.soft(candidate, file.fileName).toBeGreaterThanOrEqual(baseline - 0.005);
    }
    if (labelled) {
      const ffmpegReport = await readFile(report, "utf8");
      expect(ffmpegReport).toContain("Stream mapping:");
      expect(ffmpegReport).not.toMatch(/auto_scale/);
      const plain = await renderRecording(tracks, { ...opts, nameLabels: false, workDir: join(dir, "plain") });
      const brightest = (file: string, crop: string) => Number(/YMAX=([\d.]+)/.exec(media("ffmpeg", [
        "-v", "error", "-ss", "1", "-i", file, "-frames:v", "1",
        "-vf", `crop=${crop},signalstats,metadata=print:key=lavfi.signalstats.YMAX:file=-`, "-an", "-f", "null", "-",
      ]))?.[1]);
      // Both cameras are pillarboxed. The tag starts in the dark left margin of each tile.
      for (const crop of ["160:54:4:750", "160:54:964:750"]) {
        const unlabelled = brightest(plain.at(-1)!.path, crop);
        const withLabel = brightest(a, crop);
        console.info("Tile label crop luma peak", crop, { unlabelled, withLabel });
        expect(unlabelled).toBeLessThan(60);
        expect(withLabel).toBeGreaterThan(180);
      }
      const frameHash = (path: string) => media("ffmpeg",
        ["-v", "error", "-ss", "1", "-i", path, "-frames:v", "1", "-an", "-f", "framemd5", "-"]);
      for (const file of videos.filter((video) => video.kind === "video")) {
        expect(frameHash(file.path)).toBe(frameHash(plain.find((video) => video.fileName === file.fileName)!.path));
      }
    }
    console.info("Direct output metadata", JSON.stringify(metadata),
      "direct/reference combined audio start seconds", starts, "WAV", wavStarts);
  }, 45000);

  it.each([
    [1, "[t0]null,pad=1920:1080:0:0:black[canvas]"],
    [3, "xstack=inputs=3:layout=0_0|960_0|0_540:fill=black,pad=1920:1080:0:0:black[canvas]"],
  ])("composes a %i-camera grid at the expected positions", async (count, tileGraph) => {
    const { dir, tracks, opts } = await fixture();
    const inputs = tracks.slice(0, 2);
    if (count === 3) {
      const camera = tracks[2]!;
      const rawPath = join(dir, "third.webm");
      await copyFile(camera.rawPath, rawPath);
      inputs.push(camera, { ...camera, rawPath, trackId: "third", participantId: "c", participantName: "Third" });
    }
    const { executable, trace } = await wrapper(dir, "normal");
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const outputs = await renderRecording(inputs, { ...opts, ffmpeg: executable });
    const commands = await argv(trace);
    expect(commands).toHaveLength(1);
    const [command] = commands;
    expect.soft(command![command!.indexOf("-filter_complex") + 1]).toContain(tileGraph);
    const combined = outputs.at(-1)!;
    expect(combined.kind).toBe("combined");
    expect(inspect(combined.path)).toMatchObject({ duration: 1.5, size: [1920, 1080], frames: [36, expect.any(Number)] });
    if (count === 3) {
      expect(measurements(["-i", combined.path, "-frames:v", "1", "-vf",
        "crop=64:64:1440:810,signalstats,metadata=print", "-an", "-f", "null", "-"])).toMatch(/lavfi\.signalstats\.YAVG=16\b/);
    }
  }, 25000);

  it("publishes the same files as conventional with recoverable packet damage", async () => {
    const { dir, tracks, opts } = await fixture();
    await damagePackets(tracks[2]!.rawPath);
    const onSkipped = vi.fn();
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...opts, onSkipped, workDir: join(dir, "conventional") });
    expect(conventional).toHaveLength(4);
    expect(onSkipped).not.toHaveBeenCalled();

    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    const { executable, trace } = await wrapper(dir, "normal");
    const direct = await renderRecording(tracks, { ...opts, ffmpeg: executable, onSkipped });
    expect(await argv(trace)).toHaveLength(1);
    expect(onSkipped).not.toHaveBeenCalled();
    expect(outputContract(direct)).toEqual(outputContract(conventional));
  }, 45000);

  it.each([
    ["failure", "plain"], ["cancel", "plain"], ["failure", "labelled"], ["cancel", "labelled"],
  ] as const)("cleans direct outputs on %s and only falls back on failure (%s)", async (mode, shape) => {
    const { dir, tracks, opts } = await fixture();
    const { executable, marker, trace } = await wrapper(dir, mode);
    const prior = join(dir, "combined.mp4");
    await writeFile(prior, "previous export");
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    if (shape === "labelled") {
      opts.font = await findFont();
      expect(opts.font, "a font for drawtext").toBeTruthy();
      opts.nameLabels = true;
      expect(await canDirectCompose(tracks, opts)).toBe(true);
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const progress = vi.fn();
    const controller = new AbortController();
    const result = withCancel(controller.signal, () => renderRecording(tracks, { ...opts, ffmpeg: executable, onProgress: progress }));
    const settled = result.catch((err: unknown) => err);
    try {
      await vi.waitFor(async () => expect(await readFile(marker, "utf8")).toBe("ready"), { timeout: 10000 });
      if (mode === "cancel") {
        const scratch = (await readdir(dir)).find((name) => name.startsWith("direct-"));
        expect(scratch).toBeDefined();
        expect((await readdir(join(dir, scratch!))).sort()).toEqual([
          "combined.mp4", ...(shape === "labelled" ? ["label-0.txt", "label-1.txt"] : []),
          "track-0.mp4", "track-1.wav", "track-2.mp4",
        ]);
        expect.soft(progress.mock.calls.some(([event]) => event.done > 0 && event.done < event.total)).toBe(true);
      }
    } finally {
      if (mode === "cancel") controller.abort();
      await settled;
    }
    try {
      const commands = await argv(trace);
      if (mode === "cancel") {
        expect(await settled).toBeInstanceOf(CancelledError);
        expect(commands).toHaveLength(1);
        expect(warn).not.toHaveBeenCalled();
      } else {
        const outputs = await result;
        expect(outputs.map((output) => output.fileName))
          .toEqual(["Host - video.mp4", "Host - audio.wav", "Guest - video.mp4", "Combined.mp4"]);
        expect(outputs.map((output) => inspect(output.path).duration)).toEqual([1.5, 1.5, 1.5, 1.5]);
        expect(commands).toHaveLength(5);
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Direct composition.*exited with 42/));
      }
      const graph = commands[0]![commands[0]!.indexOf("-filter_complex") + 1]!;
      expect(graph.match(/drawtext=/g) ?? []).toHaveLength(shape === "labelled" ? 2 : 0);
      const paths = commands[0]!.filter((arg) => arg.startsWith(join(dir, "direct-")));
      expect(paths).toHaveLength(4);
      for (const path of paths) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readdir(dir)).filter((name) => name.startsWith("direct-"))).toEqual([]);
      expect(await readFile(prior, "utf8")).toBe("previous export");
    } finally {
      warn.mockRestore();
    }
  }, 35000);
});

function audioStart(path: string) {
  return Number(/silence_end: ([\d.]+)/.exec(measurements([
    "-i", path, "-af", "silencedetect=n=-45dB:d=0.05", "-vn", "-f", "null", "-",
  ]))?.[1]);
}
