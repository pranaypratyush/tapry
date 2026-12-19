import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    durationMs: 1500, nameLabels: false, font: null, availableParallelism: () => 16,
  };
  return { dir, tracks, opts };
}

type ShareShape = "single" | "disjoint" | "overlap" | "touching";

const LOOK = { ...NO_FILTERS, brightness: 1 as const, look: "warm" as const, mirrored: true };
const BLUR = { ...NO_FILTERS, background: "blur" as const };

async function effectsFixture(shape: "look" | "timed look" | "blur" | "timed blur", rejoin = false) {
  const result = await fixture();
  const { dir, tracks } = result;
  const camera = tracks[0]!;
  camera.rawPath = join(dir, "effect-camera.webm");
  media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `nullsrc=s=160x90:r=24:d=${rejoin ? 0.5 : 1.5}`,
    "-vf", "geq=lum='if(lt(X,80),62,148)+32*mod(floor(X/2)+floor(Y/2),2)':cb=90:cr=170",
    "-c:v", "libvpx-vp9", "-crf", "10", "-b:v", "0", camera.rawPath]);
  const timed = shape.startsWith("timed");
  if (shape.includes("look")) camera.offsetMs = 250;
  const filters = shape.includes("blur") ? BLUR : LOOK;
  if (timed) camera.filterSpans = [{ fromMs: 500, toMs: 1000, filters }];
  else camera.filters = filters;
  if (shape.includes("blur")) {
    const rawPath = join(dir, "mask.webm");
    media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
      "nullsrc=s=160x90:r=15:d=1.5,format=gray,geq=lum='255*lt(X,80)'",
      "-c:v", "libvpx", "-b:v", "600k", rawPath]);
    const mask = { rawPath, offsetMs: 0 };
    if (timed) camera.masks = [mask];
    else camera.mask = mask;
  }
  if (rejoin) {
    camera.endOffsetMs = 500;
    const rawPath = join(dir, "effect-rejoin.webm");
    const maskPath = join(dir, "mask-rejoin.webm");
    await copyFile(camera.rawPath, rawPath);
    await copyFile(camera.mask!.rawPath, maskPath);
    tracks.push({ ...camera, rawPath, trackId: "effect-rejoin", offsetMs: 750, endOffsetMs: 1250,
      filters: undefined, mask: undefined, masks: [{ rawPath: maskPath, offsetMs: 750 }],
      filterSpans: [{ fromMs: 1000, toMs: 1250, filters: { ...LOOK, background: "blur" } }] });
    camera.filters = { ...LOOK, background: "blur" };
  }
  return result;
}

async function screenFixture(shape: ShareShape = "single") {
  const { dir, tracks, opts } = await fixture("80x90");
  const secondStart = { disjoint: 1250, overlap: 875, touching: 1125 };
  const windows = [[500, 1125], ...(shape === "single" ? [] : [[secondStart[shape], 1375]])];
  const shares: TrackInput[] = windows.map(([offsetMs, endOffsetMs], i) => {
    const rawPath = join(dir, `share-${i}.webm`);
    // During an overlap, the earlier piece is brighter. Last-piece-wins would turn it gray.
    const color = (shape === "overlap" ? i === 0 : i === 1) ? "white" : "gray";
    media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=12:d=0.25`,
      ...(shape === "overlap" || shape === "touching" ? ["-vf", "drawbox=x=60:y=25:w=40:h=35:c=0x999084:t=2"] : []),
      "-c:v", "libvpx-vp9", rawPath]);
    return { ...tracks[0]!, kind: "screen", trackId: `share-${i}`, rawPath, offsetMs: offsetMs!, endOffsetMs };
  });
  return { dir, tracks: [...tracks, ...shares], opts, shares };
}

async function speakerFixture(sharing: boolean, rejoin = false) {
  const { dir, tracks, opts } = await fixture();
  const durationMs = 6250;
  const camera = (id: string, color: string, seconds: number) => {
    const path = join(dir, `${id}-solid.webm`);
    media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=24:d=${seconds}`,
      "-vf", "drawbox=x=55:y=26:w=39:h=28:c=0x998880:t=2:enable='gte(t,0.25)'", "-c:v", "libvpx-vp9", path]);
    return path;
  };
  const mic = (id: string, seconds: number) => {
    const path = join(dir, `${id}-tone.webm`);
    media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `sine=frequency=701:sample_rate=48000:duration=${seconds}`,
      "-c:a", "libopus", path]);
    return path;
  };
  tracks[0]!.rawPath = camera("host", "0x404040", 5.625);
  tracks[0]!.offsetMs = 625;
  tracks[1]!.rawPath = mic("host", rejoin ? 1.1 : 2.45);
  tracks[1]!.offsetMs = 500;
  tracks[2]!.rawPath = camera("guest", "0xB0B0B0", 6.25);
  tracks.push({ ...tracks[2]!, kind: "audio", trackId: "guest-mic", rawPath: mic("guest", 3.25), offsetMs: 3000 });
  if (rejoin) tracks.push({ ...tracks[1]!, trackId: "host-mic-rejoin", rawPath: mic("host-rejoin", 1.2), offsetMs: 1750 });
  const shares = sharing ? [[1000, 2000, "gray"], [1500, 2500, "white"]].map(([start, end, color], i): TrackInput =>
    ({ ...tracks[i * 2]!, trackId: `overlap-${i}`, kind: "screen", rawPath: camera(`share-${i}`, String(color), 0.5),
      offsetMs: Number(start), endOffsetMs: Number(end) })) : [];
  return { dir, tracks: [...tracks, ...shares], shares, opts: { ...opts, durationMs, combinedLayout: "speaker" as const } };
}

async function reconnectFixture() {
  const { dir, tracks, opts } = await fixture();
  const [camera, mic, guest] = tracks as [TrackInput, TrackInput, TrackInput];
  const clip = (id: string, source: string) => {
    const path = join(dir, `${id}.webm`);
    media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, "-c:v", "libvpx-vp9", path]);
    return path;
  };
  const pieces: TrackInput[] = [
    { ...camera, rawPath: clip("first", "testsrc2=size=160x90:rate=24:duration=0.5"), endOffsetMs: 500 },
    { ...camera, trackId: "rejoin", rawPath: clip("rejoin", "color=c=green:s=160x90:r=24:d=0.375,drawbox=0:0:80:90:white:t=fill"),
      offsetMs: 875, endOffsetMs: 1250 },
    { ...camera, trackId: "overlap", rawPath: clip("overlap", "color=c=gray:s=160x90:r=24:d=0.375"),
      offsetMs: 1125, endOffsetMs: 1500 },
  ];
  const voice = (id: string, filter?: string) => {
    const path = join(dir, `${id}.webm`);
    media("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=701:sample_rate=48000:duration=0.3",
      ...(filter ? ["-af", filter] : []), "-c:a", "libopus", path]);
    return path;
  };
  const guestMic = { ...guest, kind: "audio" as const, trackId: "guest-mic",
    rawPath: voice("guest-mic", "asetpts=PTS+gte(T\\,0.1)*0.3/TB"), offsetMs: 427, hasGaps: true };
  return { dir, opts, pieces, tracks: [pieces[0]!, { ...mic, rawPath: voice("first-mic") }, guest,
    ...pieces.slice(1), { ...mic, trackId: "rejoin-mic", rawPath: voice("rejoin-mic"), offsetMs: 927 }, guestMic] };
}

async function wrapper(
  dir: string, mode: "normal" | "failure" | "cancel" | "broken look" | "broken mask", captureReport = false,
  stage: "graph" | "staging" | "speech" = "graph",
) {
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
const unavailable = ${JSON.stringify(mode === "broken look" ? "eq=brightness=" : mode === "broken mask" ? "scale2ref=" : "")};
if (unavailable) {
  const graph = args.findIndex((arg) => arg.includes(unavailable));
  if (graph >= 0) args[graph] = args[graph].replace(unavailable, "unavailable_filter=");
}
const result = spawnSync("ffmpeg", args, { stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 2);
const stage = ${JSON.stringify(stage)};
const matched = stage === "graph" ? args.some((arg) => arg.endsWith("/combined.mp4")) :
  stage === "staging" ? args.at(-1).endsWith(".wav") : args.some((arg) => arg.startsWith("silencedetect="));
if (matched && args.some((arg) => arg.startsWith(${JSON.stringify(join(dir, "direct-"))}))) {
  fs.writeFileSync(${JSON.stringify(marker)}, "ready");
  ${mode === "cancel" ? "setInterval(() => {}, 1000);" : `process.exit(${mode === "failure" ? 42 : 0});`}
}
`, { mode: 0o700 });
  return { executable, trace, marker, report };
}

async function argv(trace: string) {
  return (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
}

function directDigest(command: string[], dir: string) {
  return createHash("sha256").update(JSON.stringify(command).replaceAll(dir, "$fixture").replace(/direct-[^/]+(?=\/)/g, "direct-attempt")).digest("hex");
}

async function replay(dir: string, command: string[], omitted: string[]) {
  await mkdir(join(dir, "replay"));
  const args = command.filter((arg) => !omitted.includes(arg)).map((arg) => arg.replace(/\/direct-[^/]+\//g, "/replay/"));
  return spawnSync("ffmpeg", args, { timeout: 25000, encoding: "utf8" });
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

async function sourceReferences(dir: string, tracks: TrackInput[], font?: string, container = "mkv") {
  const cameras = tracks.filter((track) => track.kind === "video").map((track) => {
    const path = join(dir, `reference-${track.trackId}.${container}`);
    const pad = track.offsetMs ? `tpad=start_duration=${track.offsetMs / 1000},` : "";
    media("ffmpeg", ["-v", "error", "-i", track.rawPath, "-vf", `fps=24,${pad}scale=-2:720,format=yuv420p`,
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
    // Noise removal remains conventional. Video-only originals carry no sound to clean.
    const filtered = tracks.map((track) => track.kind === "video" ? { ...track, filters: { ...NO_FILTERS, noiseRemoval: true } } : track);
    await renderRecording(filtered, { ...opts, ffmpeg: executable, workDir: join(dir, "grid") });
    expect((await argv(trace)).slice(6)).toEqual(commands.slice(2));
  }, 35000);

  it("admits continuous CPU camera grids and declines unsupported tracks, streams and options", async () => {
    const { dir, tracks, opts } = await fixture();
    const [cam, mic, guest] = tracks as [TrackInput, TrackInput, TrackInput];
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    for (const config of [
      { videoEncoder: "h264_nvenc" }, { videoHwaccel: "cuda" }, { logoPath: "logo" },
      { loudness: { lufs: -16, truePeakDb: -1, maxBoostDb: 20 } },
      { audioFormat: "flac" }, { guestVideoOnly: true }, { videoQuality: "2160p" },
    ] as const) expect(await canDirectCompose(tracks, { ...opts, ...config }), JSON.stringify(config)).toBe(false);
    const speaker = { ...opts, combinedLayout: "speaker" as const };
    expect(await canDirectCompose(tracks, { ...speaker, durationMs: 30 * 60_000 + 1 })).toBe(false);
    const rejoinedMic = join(dir, "rejoined-mic.webm");
    await copyFile(mic.rawPath, rejoinedMic);
    expect(await canDirectCompose([...tracks, { ...mic, trackId: "rejoined", rawPath: rejoinedMic }], speaker)).toBe(true);
    const embedded = join(dir, "embedded-audio.webm");
    media("ffmpeg", ["-v", "error", "-i", cam.rawPath, "-i", mic.rawPath, "-c", "copy", embedded]);
    const zeroPath = join(dir, "zero-screen.webm");
    await copyFile(cam.rawPath, zeroPath);
    const zeroScreen: TrackInput = { ...cam, trackId: "zero", kind: "screen", rawPath: zeroPath, offsetMs: 500, endOffsetMs: 500 };
    expect(await canDirectCompose([cam, mic, guest, zeroScreen], opts)).toBe(false);
    const oversized = await Promise.all(Array.from({ length: 13 }, async (_, i) => {
      const rawPath = join(dir, `piece-${i}.webm`);
      await copyFile(cam.rawPath, rawPath);
      return { ...cam, trackId: String(i), rawPath };
    }));
    const unsupported: [string, TrackInput[]][] = [
      ["no camera", [mic]], ["audio-only tile", [mic, guest]], ["screen", [{ ...cam, kind: "screen" }, mic]],
      ["noise removal", [{ ...cam, filters: { ...NO_FILTERS, noiseRemoval: true } }]],
      ["timed noise removal", [{ ...cam, filterSpans: [{ fromMs: 0, toMs: 500, filters: { ...NO_FILTERS, noiseRemoval: true } }] }]],
      ["mask", [{ ...cam, mask: { rawPath: "mask", offsetMs: 0 } }]],
      ["timed masks", [{ ...cam, masks: [{ rawPath: "mask", offsetMs: 0 }] }]],
      ["reused mask input", [{ ...cam, filters: BLUR, mask: { rawPath: cam.rawPath, offsetMs: 0 } }]],
      ["shared original", [cam, { ...guest, rawPath: cam.rawPath }]],
      ["too many inputs", oversized],
      ["too many cameras", Array.from({ length: 5 }, (_, i) => ({ ...cam, trackId: String(i), participantId: String(i), rawPath: String(i) }))],
      ["wrong stream", [{ ...cam, rawPath: mic.rawPath }]], ["embedded audio", [{ ...cam, rawPath: embedded }]],
      ["probe failure", [{ ...cam, rawPath: "absent.webm" }]],
    ];
    for (const [label, inputs] of unsupported) expect(await canDirectCompose(inputs, opts), label).toBe(false);
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    expect(await canDirectCompose(tracks, opts)).toBe(false);
  }, 25000);

  it.each(["look", "timed look", "blur", "timed blur", "blur rejoin"] as const)(
    "matches conventional camera effects (%s)", async (shape) => {
    const rejoin = shape === "blur rejoin";
    const { dir, tracks, opts } = await effectsFixture(rejoin ? "blur" : shape, rejoin);
    const { executable, trace } = await wrapper(dir, "normal");
    const fallback = vi.fn(), filterFailed = vi.fn();
    const options = { ...opts, onDirectCompositionFallback: fallback, onFilterFailed: filterFailed };
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const before = await renderRecording(tracks, { ...options, ffmpeg: executable, workDir: join(dir, "conventional") });
    const baseCalls = await argv(trace);
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    const after = await renderRecording(tracks, { ...options, ffmpeg: executable });
    expect(fallback).not.toHaveBeenCalled();
    expect(filterFailed).not.toHaveBeenCalled();
    const calls = (await argv(trace)).slice(baseCalls.length);
    expect(calls).toHaveLength(1);
    const command = calls[0]!;
    const masks = tracks.flatMap((track) => track.mask ? [track.mask] : track.masks ?? []);
    expect(command.flatMap((arg, i) => arg === "-i" ? [command[i+1]] : []))
      .toEqual([...tracks, ...masks].map((source) => source.rawPath));
    const graph = command[command.indexOf("-filter_complex") + 1]!;
    for (const [i, track] of tracks.entries()) {
      expect(graph.split(`[${i}:${track.kind === "audio" ? "a" : "v"}]`)).toHaveLength(2);
    }
    expect(graph.match(/scale=/g)).toHaveLength(rejoin ? 5 : 4);
    expect(outputContract(after)).toEqual(outputContract(before));
    // Replay the conventional effect chain from the originals with lossless outputs.
    // The same lossless camera pictures feed the reference program layout.
    const refs = new Map<string, string>();
    const videoOutputs = new Set(before.filter((file) => file.kind !== "audio").map((file) => file.path));
    for (const recorded of baseCalls) {
      const output = recorded.at(-1)!;
      if (!videoOutputs.has(output) && !output.endsWith(".part.mp4")) continue;
      const path = join(dir, `effect-reference-${refs.size}.nut`);
      const stop = recorded.indexOf(output === before.at(-1)!.path ? "-c:a" : "-c:v");
      expect(stop).toBeGreaterThan(0);
      media("ffmpeg", [...recorded.slice(0, stop).map((arg) => refs.get(arg) ?? arg),
        "-t", "1.5", "-c:v", "ffv1", "-c:a", "pcm_s16le", path]);
      refs.set(output, path);
    }
    for (const [i, file] of before.entries()) {
      if (file.kind === "audio") continue;
      const reference = refs.get(file.path)!;
      const baseline = lumaSsim(file.path, reference), candidate = lumaSsim(after[i]!.path, reference);
      console.info("Camera effects SSIM", { shape, file: file.fileName, baseline, candidate });
      expect(candidate, file.fileName).toBeGreaterThanOrEqual(baseline - 0.005);
    }

    for (const [i, file] of after.entries()) {
      if (file.kind === "video") continue;
      const onset = [audioStart(before[i]!.path), audioStart(file.path)] as const;
      console.info("Camera effects audio onset", { shape, file: file.fileName, onset });
      expect(Math.abs(onset[1] - onset[0])).toBeLessThanOrEqual(0.020);
    }
    const indices = rejoin ? [11, 12, 17, 18, 23, 24, 29, 30] : [5, 11, 12, 23, 24, 25, 30];
    const measures = (path: string) => {
      const region = (area: string) => { const frames = lumaFrames(path, area); return indices.map((i) => frames[i]!); };
      if (!shape.includes("blur")) return [region("8:8:164:164"), region("8:8:804:164")];
      if (rejoin) {
        expect(region("8:8:164:164").filter((_, i) => [1, 2, 7].includes(i))).toEqual([16, 16, 16]);
        expect(region("8:8:804:164").filter((_, i) => [1, 2, 7].includes(i))).toEqual([16, 16, 16]);
      }
      return [["8:8:164:164", "8:8:180:164"], ["8:8:804:164", "8:8:820:164"]].map(([a, b]) => {
        const first = region(a!), second = region(b!);
        return first.map((value, i) => Math.abs(value - second[i]!));
      });
    };
    const conventional = measures(before[0]!.path), direct = measures(after[0]!.path);
    console.info("Camera effects crops", { shape, indices, conventional, direct });
    for (const [side, baseline] of conventional.entries()) {
      expect(direct[side]!.every((value, i) => Math.abs(value - baseline[i]!) < 5)).toBe(true);
    }
    const [left, right] = direct;
    if (rejoin) {
      expect(left![0]).toBeLessThan(10);
      expect(right![0]).toBeGreaterThan(20);
      expect(left![3]).toBeGreaterThan(20);
      expect(right![4]).toBeGreaterThan(20);
      expect(left![5]).toBeLessThan(10);
      expect(right![5]).toBeGreaterThan(20);
      for (const area of ["16:16:120:393", "16:16:600:393"]) {
        const baseline = lumaFrames(before.at(-1)!.path, area), candidate = lumaFrames(after.at(-1)!.path, area);
        expect(indices.map((i) => Math.abs(candidate[i]! - baseline[i]!)).every((delta) => delta < 5)).toBe(true);
        expect([candidate[12], candidate[17], candidate[30]]).toEqual([16, 16, 16]);
        expect(candidate[18]).toBeGreaterThan(40);
      }
    } else if (shape.includes("look")) {
      expect(left![0]).toBe(16);
      expect(left![2]).toBeGreaterThan(right![2]! + 35);
      if (shape === "timed look") {
        expect(right![1]).toBeGreaterThan(left![1]! + 35);
        expect(left![4]).toBeGreaterThan(right![4]! + 35);
        expect(right![5]).toBeGreaterThan(left![5]! + 35);
      }
    } else {
      expect(left![2]).toBeGreaterThan(20);
      expect(right![2]).toBeLessThan(10);
      if (shape === "timed blur") {
        expect(right![1]).toBeGreaterThan(20);
        expect(right![4]).toBeLessThan(10);
        expect(right![5]).toBeGreaterThan(20);
      }
    }
  }, 60000);

  it.each(["missing mask", "broken filter", "broken mask graph", "missing masks on rejoin", "broken mask graph on rejoin"] as const)(
    "keeps the file and reports %s once", async (failure) => {
    const rejoin = failure.endsWith("on rejoin");
    const { dir, tracks, opts } = await effectsFixture(failure === "broken filter" ? "look" : "blur", rejoin);
    const prior = join(dir, "combined.mp4");
    await writeFile(prior, "prior export");
    const retry = !failure.startsWith("missing");
    const { executable, trace } = await wrapper(dir, failure === "broken filter" ? "broken look" : retry ? "broken mask" : "normal");
    if (!retry) tracks[0]!.mask!.rawPath = join(dir, "missing-mask.webm");
    if (failure === "broken mask graph") tracks[0]!.filters = { ...LOOK, background: "blur" };
    if (failure === "missing masks on rejoin") {
      const piece = tracks.at(-1)!;
      piece.filterSpans = undefined;
      piece.filters = BLUR;
      piece.mask = { rawPath: join(dir, "missing-rejoin-mask.webm"), offsetMs: piece.offsetMs };
      piece.masks = undefined;
    }
    const filterFailed = vi.fn(), fallback = vi.fn();
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...opts, ffmpeg: executable, workDir: join(dir, "control"), onFilterFailed: filterFailed });
    const events = [...filterFailed.mock.calls];
    filterFailed.mockClear();
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    const files = await renderRecording(tracks, { ...opts, ffmpeg: executable, workDir: join(dir, "render"),
      onFilterFailed: filterFailed, onDirectCompositionFallback: fallback });
    expect(files).toHaveLength(4);
    expect(outputContract(files)).toEqual(outputContract(conventional));
    expect(filterFailed.mock.calls).toEqual(events);
    expect(filterFailed).toHaveBeenCalledTimes(1);
    expect(filterFailed).toHaveBeenCalledWith({ participantId: "a", name: "Host", kind: "video" });
    expect(fallback).toHaveBeenCalledTimes(retry ? 1 : 0);
    const calls = await argv(trace);
    const attempt = calls.findIndex((args) => args.some((arg) => arg.startsWith(join(dir, "render", "direct-"))));
    expect(attempt).toBeGreaterThanOrEqual(0);
    const publishedCalls = calls.slice(attempt + Number(retry));
    const camera = publishedCalls.filter((args) => args.some((arg, i) => arg === files[0]!.path && args[i - 1] !== "-i")).at(-1)!;
    expect(camera.join(" ")).not.toContain("scale2ref=");
    if (!rejoin || !retry) expect(camera.some((arg) => arg.includes("eq=brightness=")))
      .toBe(failure === "broken mask graph" || rejoin);
    if (rejoin && retry) expect(publishedCalls.filter((args) => args.at(-1)?.endsWith(".part.mp4")))
      .toHaveLength(4); // Both pieces retry without their unusable mask graph.
    expect(files[0]!.path.includes("/conventional-")).toBe(retry);
    expect((await readdir(join(dir, "render"))).filter((name) => name.startsWith("direct-"))).toHaveLength(retry ? 0 : 1);
    expect(await readFile(prior, "utf8")).toBe("prior export");
  }, 35000);

  it("reports an unusable mask once when direct rendering fails", async () => {
    const { dir, tracks, opts } = await effectsFixture("blur");
    tracks[0]!.mask!.rawPath = join(dir, "missing.webm");
    const { executable } = await wrapper(dir, "failure");
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const failed = vi.fn(), fallback = vi.fn();
    await renderRecording(tracks, { ...opts, ffmpeg: executable, onFilterFailed: failed, onDirectCompositionFallback: fallback });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith({ participantId: "a", name: "Host", kind: "video" });
  }, 60000);

  it("reports a missing timed blur mask once after direct rendering", async () => {
    const { dir, tracks, opts } = await effectsFixture("timed blur");
    tracks[0]!.masks![0]!.rawPath = join(dir, "missing.webm");
    tracks[0]!.filterSpans = [{ fromMs: 0, toMs: null, filters: BLUR }];
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const failed = vi.fn(), fallback = vi.fn();
    const files = await renderRecording(tracks, { ...opts, onFilterFailed: failed, onDirectCompositionFallback: fallback });
    expect(files.at(-1)!.path).toContain("/direct-");
    expect(fallback).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith({ participantId: "a", name: "Host", kind: "video" });
  }, 60000);

  it("declines thirteen inputs including masks and screen effects", async () => {
    const { dir, tracks, opts } = await fixture();
    const camera = tracks[0]!;
    const originals = await Promise.all(Array.from({ length: 11 }, async (_, i) => {
      const rawPath = join(dir, `budget-${i}.webm`);
      await copyFile(camera.rawPath, rawPath);
      return { ...camera, trackId: `budget-${i}`, rawPath, ...(i < 2 ? { filters: BLUR, mask: { rawPath: join(dir, `mask-${i}.webm`), offsetMs: 0 } } : {}) };
    }));
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(originals, opts)).toBe(false);
    const screenPath = join(dir, "screen-only.webm");
    await copyFile(camera.rawPath, screenPath);
    const screen = { ...camera, kind: "screen" as const, trackId: "share", rawPath: screenPath, endOffsetMs: 1000 };
    expect(await canDirectCompose([camera, { ...screen, filters: LOOK }], opts)).toBe(false);
    expect(await canDirectCompose([camera, { ...screen, filters: BLUR, mask: { rawPath: join(dir, "screen-mask.webm"), offsetMs: 0 } }], opts)).toBe(false);
  }, 30000);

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
    const combinedIndex = command!.indexOf(combined.path);
    const previousOutputIndex = command!.indexOf(outputs.at(-2)!.path);
    expect(previousOutputIndex).toBeGreaterThan(-1);
    expect(combinedIndex).toBeGreaterThan(previousOutputIndex);
    const combinedArgs = command!.slice(previousOutputIndex + 1, combinedIndex);
    expect(combinedArgs.flatMap((arg, i) => arg === "-c:a" || arg === "-aac_coder" ? combinedArgs.slice(i, i + 2) : []))
      .toEqual(["-c:a", "aac", "-aac_coder", "fast"]);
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

  it("shares a reconnect graph with matched black, silence and lighten overlap", async () => {
    const { dir, tracks, pieces, opts } = await reconnectFixture();
    const guest = tracks[2]!;
    const { executable, trace } = await wrapper(dir, "normal");
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...opts, workDir: join(dir, "conventional") });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const direct = await renderRecording(tracks, { ...opts, ffmpeg: executable });
    const commands = await argv(trace);
    expect(commands).toHaveLength(1);
    const command = commands[0]!;
    expect(command.flatMap((arg, i) => arg === "-i" ? [command[i + 1]] : [])).toEqual(tracks.map((track) => track.rawPath));
    const graph = command[command.indexOf("-filter_complex") + 1]!;
    for (const [i, track] of tracks.entries()) {
      expect(graph.split(`[${i}:${track.kind === "audio" ? "a" : "v"}]`)).toHaveLength(2);
    }
    expect(graph.match(/blend=all_mode=lighten/g)).toHaveLength(2);
    expect(directDigest(command, dir)).toBe("a5342ea9223d10fba2f0711445f7e0038ea57c9eb059890237a6da7dcc3c7c9a");
    expect(graph).toContain("aresample=48000:async=1:first_pts=0");
    expect(command.slice(-3)).toEqual(["-f", "null", "-"]);
    expect(outputContract(direct)).toEqual(outputContract(conventional));
    expect(direct.filter((file) => file.kind === "video" || file.kind === "combined")
      .map((file) => inspect(file.path).frames[0])).toEqual([36, 36, 36]);

    const hostRef = join(dir, "reference-rejoin.mkv");
    media("ffmpeg", ["-v", "error", ...pieces.flatMap((piece) => ["-i", piece.rawPath]), "-filter_complex",
      "[0:v]fps=24,scale=1280:720,tpad=stop_duration=1[a];[1:v]fps=24,scale=1280:720,tpad=start_duration=0.875:stop_duration=0.25[b];" +
      "[2:v]fps=24,scale=1280:720,tpad=start_duration=1.125[c];" +
      "[a][b]blend=all_mode=lighten[d];[d][c]blend=all_mode=lighten[v]",
      "-map", "[v]", "-c:v", "ffv1", hostRef]);
    const references = await sourceReferences(dir, [{ ...pieces[0]!, rawPath: hostRef }, guest]);
    const videos = direct.filter((file) => file.kind !== "audio");
    expect(videos).toHaveLength(references.length);
    for (const [i, file] of videos.entries()) {
      const old = conventional.find((output) => output.fileName === file.fileName)!;
      const baseline = lumaSsim(old.path, references[i]!);
      const candidate = lumaSsim(file.path, references[i]!);
      console.info("Reconnect luma SSIM", file.fileName, { baseline, candidate, delta: candidate - baseline });
      expect(candidate, file.fileName).toBeGreaterThanOrEqual(baseline - 0.005);
    }
    const luma = (path: string, time: string, crop: string) => Number(/YAVG=([\d.]+)/.exec(media("ffmpeg", [
      "-v", "error", "-ss", time, "-i", path, "-frames:v", "1",
      "-vf", `crop=${crop},signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`, "-an", "-f", "null", "-",
    ]))?.[1]);
    for (const [i, left, right] of [[0, "32:32:64:64", "32:32:896:64"], [2, "32:32:64:334", "32:32:672:334"]] as const) {
      for (const [time, crop, target] of [["0.625", left, 16], ["0.875", left, 235],
        ["1.000", right, 81], ["1.166", left, 235], ["1.166", right, 126]] as const) {
        const baseline = luma(conventional.find((file) => file.fileName === videos[i]!.fileName)!.path, time, crop);
        const candidate = luma(videos[i]!.path, time, crop);
        console.info("Reconnect crop YAVG", videos[i]!.kind, time, crop, { baseline, candidate });
        expect(Math.abs(baseline - target)).toBeLessThan(8);
        expect(Math.abs(candidate - baseline)).toBeLessThan(3);
      }
    }
    for (const file of direct.filter((item) => item.kind === "audio" || item.kind === "combined")) {
      const old = conventional.find((output) => output.fileName === file.fileName)!;
      const onset = [audioStart(old.path), audioStart(file.path)];
      console.info("Reconnect audio onset", file.fileName, onset);
      expect(Math.abs(onset[0]! - onset[1]!)).toBeLessThanOrEqual(0.02);
    }
    const silence = (path: string, time: string) => Number(/max_volume: (-?[\d.]+)/.exec(measurements([
      "-ss", time, "-i", path, "-t", "0.08", "-af", "volumedetect", "-vn", "-f", "null", "-",
    ]))?.[1]);
    for (const [renderer, outputs] of [["conventional", conventional], ["direct", direct]] as const) {
      for (const [name, gap] of [["Host", "0.55"], ["Guest", "0.65"]]) {
        const path = outputs.find((file) => file.fileName === `${name} - audio.wav`)!.path;
        const gapPeak = silence(path, gap!);
        const resumedPeak = silence(path, "0.96");
        console.info("Reconnect mic peak dBFS", renderer, name, { gapPeak, resumedPeak });
        expect(gapPeak).toBeLessThan(-80);
        expect(resumedPeak).toBeGreaterThan(-50);
      }
    }
  }, 60000);

  it("holds the final frame of a shortened single camera in both outputs", async () => {
    const { dir, tracks, opts } = await fixture();
    const short = join(dir, "short.webm");
    media("ffmpeg", ["-v", "error", "-i", tracks[0]!.rawPath, "-t", "0.5", "-c", "copy", short]);
    tracks[0] = { ...tracks[0]!, rawPath: short, endOffsetMs: 500 };
    const { executable, trace } = await wrapper(dir, "normal");
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...opts, workDir: join(dir, "conventional") });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const direct = await renderRecording(tracks, { ...opts, ffmpeg: executable });
    expect(await argv(trace)).toHaveLength(1);
    expect(outputContract(direct)).toEqual(outputContract(conventional));
    const frame = (file: OutputFile, time: string, crop: string) => execFileSync("ffmpeg", [
      "-v", "error", "-ss", time, "-i", file.path, "-vf", `crop=${crop}`,
      "-frames:v", "1", "-an", "-f", "rawvideo", "-pix_fmt", "gray", "-",
    ], { timeout: 10000 });
    const meanDifference = (a: Buffer, b: Buffer) => {
      expect(a.length).toBe(b.length);
      return a.reduce((sum, value, i) => sum + Math.abs(value - b[i]!), 0) / a.length;
    };
    for (const file of [direct[0]!, direct.at(-1)!]) {
      const crop = file.kind === "video" ? "640:360:0:0" : "960:540:0:270";
      const old = conventional.find((output) => output.fileName === file.fileName)!;
      const tail = frame(file, "1.25", crop);
      expect(tail.reduce((sum, value) => sum + value, 0) / tail.length).toBeGreaterThan(25);
      expect(meanDifference(tail, frame(file, "0.45", crop))).toBeLessThan(2);
      expect(meanDifference(tail, frame(old, "1.25", crop))).toBeLessThan(2);
    }
  }, 40000);

  it.each([[2, "1", "1"], [4, "1", "1"], [8, "2", "3"], [16, "4", "6"], [32, "4", "6"]] as const)(
    "bounds direct video threads with %i available CPUs", async (cpus, decode, encode) => {
      const { dir, tracks, opts } = await fixture();
      const { executable, trace } = await wrapper(dir, "normal");
      vi.stubEnv("DIRECT_COMPOSITION", "true");
      await renderRecording([tracks[0]!], { ...opts, ffmpeg: executable, availableParallelism: () => cpus });
      const commands = await argv(trace);
      expect(commands).toHaveLength(1);
      const command = commands[0]!;
      expect(command[command.indexOf("-threads") + 1]).toBe(decode);
      expect(command.flatMap((arg, i) => arg === "-threads:v" ? [command[i + 1]] : [])).toEqual([encode, encode]);
      if (cpus >= 16) expect(directDigest(command, dir)).toBe("2b93680929df9e6d0a0483e30e4233c9fc23d4f0b80b0b4a0adabbcc7126fd57");
    },
  );

  it("requires strict decoding to catch a truncated reconnect packet that otherwise exits successfully", async () => {
    const { dir, tracks, pieces, opts } = await reconnectFixture();
    const cut = join(dir, "truncated.mp4");
    media("ffmpeg", ["-v", "error", "-i", pieces[2]!.rawPath, "-c:v", "libx264", "-movflags", "+faststart", cut]);
    const { packets } = JSON.parse(media("ffprobe", ["-v", "error", "-show_packets", "-show_entries", "packet=pos,size", "-of", "json", cut]));
    const { pos, size } = packets[1];
    await writeFile(cut, (await readFile(cut)).subarray(0, Number(pos) + Math.floor(Number(size) / 2)));
    pieces[2]!.rawPath = cut;
    const { executable, trace } = await wrapper(dir, "normal");
    const onSkipped = vi.fn();
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...opts, onSkipped, workDir: join(dir, "baseline") });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const fallback = vi.fn();
    const result = await renderRecording(tracks, { ...opts, ffmpeg: executable, onSkipped, onDirectCompositionFallback: fallback });
    expect(onSkipped).not.toHaveBeenCalled();
    expect(outputContract(result)).toEqual(outputContract(conventional));
    const command = (await argv(trace))[0]!;
    const loose = await replay(dir, command, ["-xerror"]);
    expect(loose.status, loose.stderr).toBe(0);
    expect(loose.stderr).toMatch(/Invalid NAL|Error splitting/i);
    expect(fallback).toHaveBeenCalledTimes(1);
    const strict = fallback.mock.calls[0]![0].ffmpegExitCode;
    expect(strict).toBeGreaterThan(0);
    console.info("Truncated reconnect FFmpeg exits", { strict, loose: loose.status });
  }, 45000);

  it("falls back and skips a shortened camera with a readable header and zero frames", async () => {
    const { dir, tracks, opts } = await fixture();
    const empty = join(dir, "empty.mov");
    media("ffmpeg", ["-v", "error", "-i", tracks[0]!.rawPath, "-c:v", "rawvideo", "-pix_fmt", "uyvy422", "-tag:v", "2vuy",
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof", empty]);
    const mov = await readFile(empty);
    const fragment = mov.indexOf("moof");
    expect(fragment).toBeGreaterThan(4);
    await writeFile(empty, mov.subarray(0, fragment - 4));
    expect(media("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", empty]).trim()).toBe("video");
    tracks[0] = { ...tracks[0]!, rawPath: empty, endOffsetMs: 500 };
    const { executable, trace } = await wrapper(dir, "normal");
    const onSkipped = vi.fn();
    const fallback = vi.fn();
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const result = await renderRecording(tracks, { ...opts, ffmpeg: executable, onSkipped, onDirectCompositionFallback: fallback });
    expect(result.map((file) => file.fileName)).toEqual(["Host - audio.wav", "Guest - video.mp4", "Combined.mp4"]);
    expect(onSkipped).toHaveBeenCalledTimes(1);
    expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({ trackId: "cam" }));
    const command = (await argv(trace))[0]!;
    const unchecked = await replay(dir, command, ["-xerror", "-abort_on", "empty_output_stream"]);
    expect(unchecked.error).toBeUndefined();
    expect(unchecked.status).not.toBeNull();
    expect(inspect(join(dir, "replay", "track-0.mp4")).streams).toEqual([]);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback.mock.calls[0]![0].ffmpegExitCode).toBeGreaterThan(0);
    console.info("Empty shortened camera FFmpeg exits", { guarded: fallback.mock.calls[0]![0].ffmpegExitCode, unchecked: unchecked.status });
    expect((await readdir(dir)).some((entry) => entry.startsWith("direct-"))).toBe(false);
  }, 45000);

  it("retries conventionally and reports a reconnect piece with readable headers and undecodable packets", async () => {
    const { dir, tracks, pieces, opts } = await reconnectFixture();
    const broken = join(dir, "broken.mp4");
    media("ffmpeg", ["-v", "error", "-i", pieces[2]!.rawPath, "-c:v", "libx264", "-movflags", "+faststart", broken]);
    const data = await readFile(broken);
    const payload = data.indexOf("mdat");
    expect(payload).toBeGreaterThan(0);
    await writeFile(broken, data.fill(0, payload + 4));
    pieces[2]!.rawPath = broken;
    const { executable, trace } = await wrapper(dir, "normal");
    const onSkipped = vi.fn();
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...opts, onSkipped, workDir: join(dir, "conventional") });
    expect(onSkipped).toHaveBeenCalledTimes(1);
    expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({ trackId: "overlap" }));
    onSkipped.mockClear();
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const recovered = await renderRecording(tracks, { ...opts, ffmpeg: executable, onSkipped });
    expect(warning).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warning.mock.calls[0]![0]))).toMatchObject({
      event: "direct_composition_fallback", ffmpegExitCode: expect.any(Number),
    });
    expect((await argv(trace))[0]).toContain(broken);
    expect(onSkipped).toHaveBeenCalledTimes(1);
    expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({ trackId: "overlap" }));
    expect(outputContract(recovered)).toEqual(outputContract(conventional));
    expect((await readdir(dir)).some((path) => path.startsWith("direct-"))).toBe(false);
  }, 45000);

  it.each(["single", "disjoint", "touching", "overlap"] as const)(
    "matches conventional share intervals, crops and streams (%s)", async (shape) => {
    const { dir, tracks, opts, shares } = await screenFixture(shape);
    const repeated = shares.length > 1;
    const font = (await findFont())!;
    expect(font).toBeTruthy();
    const { executable, trace, report } = await wrapper(dir, "normal", true);
    const labelledOpts = { ...opts, font, nameLabels: true };
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...labelledOpts, workDir: join(dir, "conventional") });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, labelledOpts)).toBe(true);
    const direct = await renderRecording(tracks, { ...labelledOpts, ffmpeg: executable });
    const commands = await argv(trace);
    expect(commands).toHaveLength(1);
    const command = commands[0]!;
    expect(command.flatMap((arg, i) => arg === "-i" ? [command[i + 1]] : [])).toEqual(tracks.map((track) => track.rawPath));
    expect(command.flatMap((arg, i) => arg === "-threads" ? [command[i + 1]] : [])).toEqual(Array(tracks.length - 1).fill("4"));
    expect(command.flatMap((arg, i) => arg === "-threads:v" ? [command[i + 1]] : [])).toEqual(["6", "6", "6", "6"]);
    const graph = command[command.indexOf("-filter_complex") + 1]!;
    expect(graph.match(/scale=1920:1080/g)).toHaveLength(shares.length);
    expect(graph.match(/scale=352:198/g)).toHaveLength(1);
    expect(graph.match(/scale=/g)).toHaveLength(5 + shares.length);
    expect(graph.match(/drawtext=/g)).toHaveLength(2);
    const ffmpegReport = await readFile(report, "utf8");
    expect(ffmpegReport).toContain("Stream mapping:");
    const automatic = [...ffmpegReport.matchAll(/\[auto_scale_\d+[^\]]*\] w:(\d+) h:(\d+).*? -> w:(\d+) h:(\d+)/g)];
    for (const [, inW, inH, outW, outH] of automatic) expect([outW, outH]).toEqual([inW, inH]);
    console.info("Share automatic conversions", automatic.map(([, w, h]) => `${w}x${h}`));
    for (const [i, track] of tracks.entries()) {
      expect(graph.split(`[${i}:${track.kind === "audio" ? "a" : "v"}]`)).toHaveLength(2);
    }
    expect(outputContract(direct)).toEqual(outputContract(conventional));
    const screen = direct.find((file) => file.kind === "screen")!;
    const combined = direct.at(-1)!;
    const intervals = shares.map((share) => [share.offsetMs / 1000, share.endOffsetMs! / 1000]);
    expect(screen.intervals).toEqual(intervals);
    expect(inspect(screen.path)).toEqual({ duration: 1.5, streams: ["video"], size: [1920, 1080], frames: [36] });
    expect(inspect(combined.path)).toMatchObject({ duration: 1.5, streams: ["video", "audio"], size: [1920, 1080], frames: [36, expect.any(Number)] });

    const [host, guest, grid] = await sourceReferences(dir, tracks, font);
    const screenRef = join(dir, "screen-reference.mkv");
    const stages = intervals.map(([start, end], i) =>
      `[${i}:v]fps=24,tpad=stop=-1:stop_mode=clone,tpad=start_duration=${start},scale=1920:1080,` +
      `drawbox=c=black:t=fill:enable='gte(t,${end})'[share${i}]`);
    const screenMap = repeated ? "[screen]" : "[share0]";
    if (repeated) stages.push("[share0][share1]blend=all_mode=lighten[screen]");
    media("ffmpeg", ["-v", "error", "-filter_complex_threads", "1", ...shares.flatMap((s) => ["-i", s.rawPath]),
      "-filter_complex", stages.join(";"), "-map", screenMap, "-t", "1.5", "-c:v", "ffv1", screenRef]);
    const programRef = join(dir, "program-reference.mkv");
    const visible = intervals.map(([start, end]) => `between(t,${start},${end})`).join("+");
    media("ffmpeg", ["-v", "error", "-filter_complex_threads", "1", "-i", grid!, "-i", screenRef, "-i", host!,
      "-filter_complex", `[2:v]scale=352:198:force_original_aspect_ratio=decrease,pad=352:198:(ow-iw)/2:(oh-ih)/2:color=0x202020,setsar=1[pip];` +
        `[0:v][1:v]overlay=enable='${visible}'[stage];[stage][pip]overlay=x=1540:y=854:enable='${visible}'[program]`,
      "-map", "[program]", "-c:v", "ffv1", programRef]);
    const videos = direct.filter((file) => file.kind !== "audio");
    for (const [i, reference] of [host!, guest!, screenRef, programRef].entries()) {
      const video = videos[i]!;
      const baseline = lumaSsim(conventional.find((file) => file.fileName === video.fileName)!.path, reference);
      const candidate = lumaSsim(video.path, reference);
      console.info("Screen-share SSIM", video.kind, { shape, baseline, candidate });
      expect(candidate, video.fileName).toBeGreaterThanOrEqual(baseline - 0.005);
    }
    for (const file of direct.filter((file) => file.kind === "audio" || file.kind === "combined")) {
      const candidate = audioStart(file.path);
      const baseline = audioStart(conventional.find((output) => output.fileName === file.fileName)!.path);
      console.info("Screen-share audio onset", file.kind, { baseline, candidate });
      expect(Math.abs(candidate - baseline)).toBeLessThanOrEqual(0.020);
    }

    const crop = (path: string, frame: number, area: string, stat = "YAVG") => Number(
      new RegExp(`${stat}=([\\d.]+)`).exec(media("ffmpeg", ["-v", "error", "-i", path, "-frames:v", "1",
        "-vf", `select=eq(n\\,${frame}),crop=${area},signalstats,metadata=print:key=lavfi.signalstats.${stat}:file=-`,
        "-an", "-f", "null", "-"]))?.[1],
    );
    const oldCombined = conventional.at(-1)!;
    const first = shape === "overlap" ? 235 : 126;
    const boundary = {
      single: [[27, 16, 43], [28, 16, 16]],
      disjoint: [[27, 16, 43], [28, 16, 16], [29, 16, 16], [30, 235, 43], [31, 235, 43]],
      touching: [[27, 235, 43], [28, 235, 43]],
      overlap: [[20, 235, 43], [21, 235, 43], [22, 235, 43], [27, 126, 43], [28, 126, 43]],
    };
    for (const [frame, scene, pip] of [[11, 16, 16], [12, first, 43], [13, first, 43], [26, first, 43],
      ...boundary[shape], ...(repeated ? [[32, shape === "overlap" ? 126 : 235, 43], [33, 16, 43], [34, 16, 16]] : [])]) {
      const baseline = [crop(oldCombined.path, frame!, "16:16:100:100"), crop(oldCombined.path, frame!, "16:16:1550:864")];
      const candidate = [crop(combined.path, frame!, "16:16:100:100"), crop(combined.path, frame!, "16:16:1550:864")];
      console.info("Share boundary frame", { shape, frame, baseline, candidate });
      for (const [i, target] of [scene!, pip!].entries()) {
        expect(Math.abs(baseline[i]! - target)).toBeLessThan(4);
        expect(Math.abs(candidate[i]! - baseline[i]!)).toBeLessThan(4);
      }
      expect(Math.abs(crop(screen.path, frame!, "16:16:100:100") - scene!)).toBeLessThan(4);
    }
    expect(crop(combined.path, 11, "110:50:4:755", "YMAX")).toBeGreaterThan(180);
    expect(crop(combined.path, shape === "overlap" ? 27 : 12, "110:50:4:755", "YMAX")).toBeLessThan(140);
    expect(crop(combined.path, repeated ? 34 : 28, "110:50:4:755", "YMAX")).toBeGreaterThan(180);
    if (shape === "disjoint") expect(crop(combined.path, 28, "110:50:4:755", "YMAX")).toBeGreaterThan(180);
    shares[0]!.endOffsetMs = shares[0]!.offsetMs;
    expect(await canDirectCompose(tracks, opts)).toBe(false);
  }, 60000);

  it.each([[false, false], [true, false], [false, true]])(
    "matches speaker cuts and overlapping share ownership (sharing=%s, mic rejoin=%s)", async (sharing, rejoin) => {
    const { dir, tracks, opts, shares } = await speakerFixture(sharing, rejoin);
    const font = (await findFont())!;
    expect(font).toBeTruthy();
    const { executable, trace } = await wrapper(dir, "normal");
    const options = { ...opts, font, nameLabels: true, ffmpeg: executable };
    vi.stubEnv("DIRECT_COMPOSITION", "false");
    const conventional = await renderRecording(tracks, { ...options, workDir: join(dir, "old") });
    const before = await argv(trace);
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, options)).toBe(true);
    const direct = await renderRecording(tracks, options);
    const commands = (await argv(trace)).slice(before.length);
    expect(commands).toHaveLength(rejoin ? 7 : 5); // Align WAVs, merge if needed, detect speech, compose.
    if (rejoin) {
      const mic = (files: OutputFile[]) => files.find((file) => file.kind === "audio" && file.participantId === "a")!.path;
      const staged = mic(direct);
      expect((await readdir(dirname(staged))).filter((name) => name.includes(".part."))).toEqual([]);
      expect(await readFile(staged)).toEqual(await readFile(mic(conventional)));
      expect(commands.filter((args) => args.includes(staged))).toHaveLength(3); // Merge, detection, final mix.
      const merge = commands.find((args) => args.at(-1) === staged)!;
      expect(merge[merge.indexOf("-filter_complex") + 1]).toBe("[0:a][1:a]amix=inputs=2:normalize=0:dropout_transition=0[a]");
    }
    const graphArgs = commands.at(-1)!;
    const graph = graphArgs[graphArgs.indexOf("-filter_complex") + 1]!;
    for (const track of tracks) expect(commands.flat().filter((arg) => arg === track.rawPath)).toHaveLength(1);
    const graphInputs = graphArgs.flatMap((arg, i) => arg === "-i" ? [graphArgs[i + 1]!] : []);
    expect(graphInputs).toHaveLength(tracks.length - Number(rejoin));
    for (const [i, path] of graphInputs.entries()) {
      expect(graph.split(`[${i}:${path.endsWith(".wav") ? "a" : "v"}]`)).toHaveLength(2);
    }
    expect(graphArgs.flatMap((arg, i) => arg === "-threads" ? [graphArgs[i + 1]] : []))
      .toEqual(Array(2 + shares.length).fill("4"));
    expect(graphArgs.flatMap((arg, i) => arg === "-threads:v" ? [graphArgs[i + 1]] : []))
      .toEqual(Array(3 + shares.length).fill("6"));
    expect(graph.match(/scale=/g)).toHaveLength(6 + 2 * shares.length);
    expect(graph.match(/drawtext=/g)).toHaveLength(4);
    const scratch = dirname(direct.at(-1)!.path);
    expect((await readdir(scratch)).filter((name) => name.startsWith("label-full-")).sort())
      .toEqual(["label-full-0.txt", "label-full-1.txt"]);
    for (const [i, name] of ["Host", "Guest"].entries()) {
      expect(await readFile(join(scratch, `label-full-${i}.txt`), "utf8")).toBe(name);
    }
    expect(outputContract(direct)).toEqual(outputContract(conventional));
    expect(inspect(direct.at(-1)!.path)).toMatchObject({ duration: 6.25, streams: ["video", "audio"], frames: [150, expect.any(Number)] });
    expect(direct.filter((file) => file.kind === "screen").map((file) => file.intervals))
      .toEqual(sharing ? [[[1, 2]], [[1.5, 2.5]]] : []);

    const cameras = (await sourceReferences(dir, tracks, undefined, "nut")).slice(0, 2);
    const screenRefs = shares.map((share, i) => {
      const path = join(dir, `overlap-reference-${i}.nut`);
      media("ffmpeg", ["-v", "error", "-i", share.rawPath, "-vf",
        `fps=24,tpad=stop=-1:stop_mode=clone,tpad=start_duration=${share.offsetMs / 1000},scale=1920:1080,` +
        `drawbox=c=black:t=fill:enable='gte(t,${share.endOffsetMs! / 1000})'`, "-t", "6.25", "-c:v", "ffv1", path]);
      return path;
    });
    const program = join(dir, "speaker-reference.nut");
    const command = before.at(-1)!;
    const videoFiles = conventional.filter((file) => file.kind === "video" || file.kind === "screen");
    const sourceByPath = new Map(videoFiles.map((file, i) => [file.path, [...cameras, ...screenRefs][i]!]));
    media("ffmpeg", [...command.slice(0, command.indexOf("-c:a")).map((arg) => sourceByPath.get(arg) ?? arg),
      "-filter_complex_threads", "1", "-t", "6.25", "-c:v", "ffv1", "-c:a", "pcm_s16le", program]);
    const originalByName = new Map(conventional.map((file) => [file.fileName, file.path]));
    for (const [i, file] of direct.filter((file) => file.kind !== "audio").entries()) {
      const source = [...cameras, ...screenRefs, program][i]!;
      const baseline = lumaSsim(originalByName.get(file.fileName)!, source);
      const candidate = lumaSsim(file.path, source);
      console.info("Speaker SSIM", { sharing, rejoin, file: file.fileName, baseline, candidate });
      expect(candidate, file.fileName).toBeGreaterThanOrEqual(baseline - 0.005);
    }
    for (const file of direct.filter((file) => file.kind === "audio" || file.kind === "combined")) {
      const onset = [audioStart(originalByName.get(file.fileName)!), audioStart(file.path)];
      console.info("Speaker audio onset", { sharing, rejoin, file: file.fileName, onset });
      expect(Math.abs(onset[1]! - onset[0]!)).toBeLessThanOrEqual(0.020);
    }
    // Outside switches, sample full-frame and PiP corners away from labels.
    const checks = [[11, 16, 16], [12, 16, 16], [13, 16, 16], [14, 16, 16], [15, 71, 71], [16, 71, 71],
      [71, 71, 71], [72, 167, 167], [73, 167, 167]];
    if (rejoin) checks.push([38, 71, 71], [39, 71, 71], [41, 71, 71], [42, 71, 71]);
    if (sharing) checks.push(
      [23, 71, 71], [24, 126, 71], [25, 126, 71], [35, 126, 71], [36, 235, 167], [37, 235, 167],
      [47, 235, 167], [48, 235, 167], [49, 235, 167], [59, 235, 167], [60, 16, 167], [61, 71, 71]);
    const paths = [conventional.at(-1)!.path, direct.at(-1)!.path];
    const crops = paths.map((path) => ["16:16:100:100", "16:16:1550:864"].map((area) => lumaFrames(path, area)));
    for (const [frame, scene, pip] of checks) {
      for (const [i, target] of [scene, pip].entries()) {
        for (const path of crops) expect(Math.abs(path[i]![frame!]! - target!), `frame ${frame}, crop ${i}`).toBeLessThan(4);
      }
    }
    for (const path of paths) {
      const labels = lumaFrames(path, "220:105:4:970", "YMAX");
      expect(labels[12]).toBeGreaterThan(215);
      expect(labels[72]).toBeGreaterThan(215);
      if (sharing) expect(labels[60]).toBeLessThan(30);
    }
    const screens = direct.filter((file) => file.kind === "screen");
    for (const [i, screen] of screens.entries()) {
      const frames = lumaFrames(screen.path, "16:16:100:100");
      const start = (screen.intervals![0]![0] * 24);
      const end = (screen.intervals![0]![1] * 24);
      expect([frames[start - 1], frames[start], frames[end - 1], frames[end], frames[end + 1]])
        .toEqual([16, i ? 235 : 126, i ? 235 : 126, 16, 16]);
    }
    console.info("Speaker boundary crops", JSON.stringify({ sharing,
      frames: checks.map(([frame]) => [frame, ...crops.map((path) => path.map((crop) => crop[frame!]))]) }));
  }, 120000);

  it("fails cleanly if direct and fallback encodes both run out of disk", async () => {
    const { dir, tracks, opts } = await fixture();
    const executable = join(dir, "disk-full.cjs");
    const trace = join(dir, "disk-full.jsonl");
    const marker = join(dir, "fallback-failed");
    const prior = join(dir, "previous.mp4");
    await writeFile(prior, "previous export");
    await writeFile(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n');
const result = spawnSync('ffmpeg', args, { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 2);
const direct = args.includes('-filter_complex') && args.some(a => a.startsWith(${JSON.stringify(join(dir, 'direct-'))}));
const fallback = args.some(a => a.startsWith(${JSON.stringify(join(dir, 'conventional-'))})) && !fs.existsSync(${JSON.stringify(marker)});
if (direct || fallback) {
  if (fallback) fs.writeFileSync(${JSON.stringify(marker)}, 'failed');
  process.stderr.write('No space left on device\\n');
  process.exit(28);
}
`, { mode: 0o700 });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const fallback = vi.fn();
    const result = await renderRecording(tracks, { ...opts, ffmpeg: executable, onDirectCompositionFallback: fallback })
      .then((outputs) => ({ outputs }), (error: unknown) => ({ error }));
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ ffmpegExitCode: 28 }));
    expect(await readFile(marker, "utf8")).toBe("failed");
    expect(result).toHaveProperty("error");
    const error = (result as { error: Error & { stderrTail?: string } }).error;
    expect(`${error.message} ${error.stderrTail ?? ""}`).toMatch(/No space left on device/i);
    expect((await readdir(dir)).filter((name) => name.startsWith("direct-") || name.startsWith("conventional-"))).toEqual([]);
    expect(await readFile(prior, "utf8")).toBe("previous export");
    const commands = await argv(trace);
    expect(commands.some((args) => args.some((arg) => arg.startsWith(join(dir, "conventional-"))))).toBe(true);
  }, 60000);

  it.each([
    ["cancel", "staging", 1], ["cancel", "speech", 3], ["failure", "staging", 1],
  ] as const)("handles %s during speaker %s", async (mode, stage, prepassCalls) => {
    const { dir, tracks, opts } = await speakerFixture(false);
    const { executable, marker, trace } = await wrapper(dir, mode, false, stage);
    const prior = join(dir, "combined.mp4");
    await writeFile(prior, "previous export");
    const fallback = vi.fn();
    const progress = vi.fn();
    const controller = new AbortController();
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    const result = withCancel(controller.signal, () => renderRecording(tracks, {
      ...opts, ffmpeg: executable, onDirectCompositionFallback: fallback, onProgress: progress,
    }));
    const settled = result.catch((error: unknown) => error);
    try {
      await vi.waitFor(async () => expect(await readFile(marker, "utf8")).toBe("ready"), { timeout: 10000 });
      if (mode === "cancel") {
        const scratch = (await readdir(dir)).find((name) => name.startsWith("direct-"));
        expect(scratch).toBeDefined();
        expect((await readdir(join(dir, scratch!))).sort()).toEqual(
          stage === "speech" ? ["track-1.wav", "track-3.wav"] : ["track-1.wav"],
        );
      }
    } finally {
      if (mode === "cancel") controller.abort();
      await settled;
    }
    const commands = await argv(trace);
    if (mode === "cancel") {
      expect(await settled).toBeInstanceOf(CancelledError);
      expect(commands).toHaveLength(prepassCalls);
      expect(progress).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    } else {
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ ffmpegExitCode: 42 }));
      const outputs = await result;
      expect(outputs.map((file) => file.fileName)).toEqual([
        "Host - video.mp4", "Host - audio.wav", "Guest - video.mp4", "Guest - audio.wav", "Combined.mp4",
      ]);
      expect(outputs.every((file) => file.path.includes("/conventional-") && inspect(file.path).duration === 6.25)).toBe(true);
      expect(commands.filter((command) => command.some((arg) => arg.startsWith(join(dir, "direct-"))))).toHaveLength(prepassCalls);
    }
    expect((await readdir(dir)).filter((name) => name.startsWith("direct-"))).toEqual([]);
    expect(await readFile(prior, "utf8")).toBe("previous export");
  }, 60000);

  it.each([
    ["cancel", "staging"], ["cancel", "speech"], ["failure", "staging"],
    ["failure", "speech"], ["storage", "staging"], ["storage", "speech"],
  ] as const)("handles rejoined speaker %s during %s", async (mode, stage) => {
    const { dir, tracks, opts } = await speakerFixture(false, true);
    const executable = join(dir, "rejoin-stage.cjs");
    const marker = join(dir, "rejoin-stage-marker");
    const prior = join(dir, "previous.mp4");
    await writeFile(prior, "previous export");
    await writeFile(executable, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
const result = spawnSync("ffmpeg", args, { stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 2);
const target = ${JSON.stringify(stage)} === "staging" ? args.at(-1).endsWith("host-mic-rejoin.part.wav") : args.some(a => a.startsWith("silencedetect="));
const direct = args.some(a => a.startsWith(${JSON.stringify(join(dir, "direct-"))}));
if (target && (direct || ${mode === "storage"})) {
  fs.writeFileSync(${JSON.stringify(marker)}, direct ? "direct" : "conventional");
  ${mode === "cancel" ? "setInterval(() => {}, 1000);" : mode === "storage" ? "process.stderr.write('No space left on device\\n'); process.exit(28);" : "process.exit(42);"}
}
`, { mode: 0o700 });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    const fallback = vi.fn();
    const controller = new AbortController();
    const result = withCancel(controller.signal, () => renderRecording(tracks, {
      ...opts, ffmpeg: executable, onDirectCompositionFallback: fallback,
    }));
    const settled = result.catch((error: unknown) => error);
    try {
      await vi.waitFor(async () => expect(await readFile(marker, "utf8")).toBe("direct"), { timeout: 20000 });
      if (mode === "cancel") {
        const scratch = (await readdir(dir)).find((name) => name.startsWith("direct-"));
        expect(scratch).toBeDefined();
        const staged = await readdir(join(dir, scratch!));
        if (stage === "staging") expect(staged).toEqual(expect.arrayContaining(["mic.part.wav", "host-mic-rejoin.part.wav"]));
        else expect(staged).toEqual(expect.arrayContaining(["track-1.wav", "track-3.wav"]));
      }
    } finally {
      if (mode === "cancel") controller.abort();
      await settled;
    }
    if (mode === "cancel") {
      expect(await settled).toBeInstanceOf(CancelledError);
      expect(fallback).not.toHaveBeenCalled();
    } else if (mode === "storage") {
      expect(await settled).toMatchObject({ stderrTail: expect.stringContaining("No space left on device") });
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(await readFile(marker, "utf8")).toBe("conventional");
    } else {
      const files = await result;
      expect(files.map((file) => file.kind)).toEqual(["video", "audio", "video", "audio", "combined"]);
      expect(fallback).toHaveBeenCalledTimes(stage === "staging" ? 1 : 0);
      expect(files.every((file) => file.path.includes(stage === "staging" ? "/conventional-" : "/direct-"))).toBe(true);
    }
    if (!(mode === "failure" && stage === "speech")) {
      expect((await readdir(dir)).filter((name) => name.startsWith("direct-"))).toEqual([]);
    }
    if (mode === "storage") expect((await readdir(dir)).filter((name) => name.startsWith("conventional-"))).toEqual([]);
    expect(await readFile(prior, "utf8")).toBe("previous export");
  }, 90000);

  it.each(["failure", "cancel"] as const)("cleans staged speaker audio and overlapping shares on %s", async (mode) => {
    const { dir, tracks, opts } = await speakerFixture(true, true);
    const { executable, marker, trace } = await wrapper(dir, mode);
    const prior = join(dir, "combined.mp4");
    await writeFile(prior, "previous export");
    const fallback = vi.fn();
    const controller = new AbortController();
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    const result = withCancel(controller.signal, () => renderRecording(tracks,
      { ...opts, ffmpeg: executable, onDirectCompositionFallback: fallback }));
    const settled = result.catch((error: unknown) => error);
    try {
      await vi.waitFor(async () => expect(await readFile(marker, "utf8")).toBe("ready"), { timeout: 25000 });
    } finally {
      if (mode === "cancel") controller.abort();
      await settled;
    }
    if (mode === "cancel") {
      expect(await settled).toBeInstanceOf(CancelledError);
      expect(fallback).not.toHaveBeenCalled();
      expect(await argv(trace)).toHaveLength(7);
    } else {
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ ffmpegExitCode: 42 }));
      const output = await result;
      expect(output).toHaveLength(7);
      expect(output.every((file) => file.path.includes("/conventional-") && inspect(file.path).duration === 6.25)).toBe(true);
    }
    expect((await readdir(dir)).filter((name) => name.startsWith("direct-"))).toEqual([]);
    expect(await readFile(prior, "utf8")).toBe("previous export");
  }, 90000);

  it.each([["unset", 1], ["unset", 2], ["true", 1], ["true", 2]] as const)(
    "renders speaker layout with %s direct and %i cameras without microphones", async (direct, count) => {
      const { tracks, opts } = await fixture();
      const cameras = [tracks[0]!, tracks[2]!].slice(0, count);
      const fallback = vi.fn();
      const skipped = vi.fn();
      vi.stubEnv("DIRECT_COMPOSITION", direct === "true" ? "true" : undefined);
      const options = { ...opts, combinedLayout: "speaker" as const, onDirectCompositionFallback: fallback, onSkipped: skipped };
      if (direct === "true") expect(await canDirectCompose(cameras, options)).toBe(true);
      const outputs = await renderRecording(cameras, options);
      expect(outputs.map((output) => output.kind)).toEqual([...cameras.map(() => "video"), "combined"]);
      expect(outputs.every((output) => inspect(output.path).duration === 1.5)).toBe(true);
      expect(fallback).not.toHaveBeenCalled();
      expect(skipped).not.toHaveBeenCalled();
    }, 60000,
  );

  it("cleans fallback scratch when cancellation interrupts rejoin merging", async () => {
    const { dir, tracks, opts } = await reconnectFixture();
    const executable = join(dir, "cancel-merge.cjs");
    const marker = join(dir, "merge-started");
    const prior = join(dir, "previous.mp4");
    await writeFile(prior, "previous export");
    await writeFile(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.some(a => a.startsWith(${JSON.stringify(join(dir, "direct-"))}))) process.exit(42);
if (args.filter(a => a.includes(".part.")).length >= 2) {
  fs.writeFileSync(${JSON.stringify(marker)}, "started");
  setInterval(() => {}, 1000);
} else {
  const result = spawnSync("ffmpeg", args, { stdio: "inherit" });
  process.exit(result.status ?? 2);
}
`, { mode: 0o700 });
    vi.stubEnv("DIRECT_COMPOSITION", "true");
    expect(await canDirectCompose(tracks, opts)).toBe(true);
    const fallback = vi.fn();
    const controller = new AbortController();
    const settled = withCancel(controller.signal, () => renderRecording(tracks, {
      ...opts, ffmpeg: executable, onDirectCompositionFallback: fallback,
    })).catch((error: unknown) => error);
    try {
      await vi.waitFor(async () => expect(await readFile(marker, "utf8")).toBe("started"), { timeout: 25000 });
    } finally {
      controller.abort();
      await settled;
    }
    expect(await settled).toBeInstanceOf(CancelledError);
    expect(fallback).toHaveBeenCalledTimes(1); // Only the deliberately failed direct graph.
    expect((await readdir(dir)).filter((name) => name.startsWith("direct-") || name.startsWith("conventional-"))).toEqual([]);
    expect(await readFile(prior, "utf8")).toBe("previous export");
  }, 60000);

  it.each([
    ["failure", "plain"], ["cancel", "plain"], ["failure", "labelled"], ["cancel", "labelled"],
    ["failure", "reconnect"], ["cancel", "reconnect"], ["failure", "screen"], ["cancel", "screen"],
    ["failure", "same-screen"], ["cancel", "same-screen"],
    ["failure", "look"], ["cancel", "look"], ["failure", "effect-rejoin"], ["cancel", "effect-rejoin"],
  ] as const)("cleans direct outputs on %s and only falls back on failure (%s)", async (mode, shape) => {
    const reconnect = shape === "reconnect";
    const effectRejoin = shape === "effect-rejoin";
    const sameScreen = shape === "same-screen";
    const screen = shape === "screen" || sameScreen;
    const { dir, tracks, opts } = await (
      reconnect ? reconnectFixture() : screen ? screenFixture(sameScreen ? "overlap" : "single") : effectRejoin ? effectsFixture("blur", true) : shape === "look" ? effectsFixture("look") : fixture()
    );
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
    if (reconnect || screen || shape === "look" || effectRejoin) expect(await canDirectCompose(tracks, opts)).toBe(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const progress = vi.fn();
    const fallback = vi.fn();
    if (shape === "labelled") opts.onDirectCompositionFallback = fallback;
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
          "track-0.mp4", "track-1.wav", "track-2.mp4", ...(reconnect ? ["track-3.wav"] : screen ? ["track-3.mp4"] : []),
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
        expect(fallback).not.toHaveBeenCalled();
      } else {
        const outputs = await result;
        expect(outputs.map((output) => output.fileName))
          .toEqual(["Host - video.mp4", "Host - audio.wav", "Guest - video.mp4",
            ...(reconnect ? ["Guest - audio.wav"] : screen ? ["Host - screen.mp4"] : []), "Combined.mp4"]);
        if (screen) expect(outputs.find((output) => output.kind === "screen")!.intervals)
          .toEqual(sameScreen ? [[0.5, 1.125], [0.875, 1.375]] : [[0.5, 1.125]]);
        for (const output of outputs) expect(inspect(output.path).duration).toBe(1.5);
        expect(commands).toHaveLength(reconnect ? 11 : sameScreen ? 8 : screen || effectRejoin ? 7 : 5);
        const event = {
          event: "direct_composition_fallback", reason: expect.stringMatching(/^Direct composition failed:.*exited with 42$/),
          ffmpegExitCode: 42, elapsedMs: expect.any(Number),
        };
        if (shape === "labelled") {
          expect(fallback).toHaveBeenCalledTimes(1);
          expect(fallback).toHaveBeenCalledWith(event);
          expect(fallback.mock.calls[0]![0].elapsedMs).toBeGreaterThan(0);
          expect(warn).not.toHaveBeenCalled();
        } else {
          expect(warn).toHaveBeenCalledTimes(1);
          const line = String(warn.mock.calls[0]![0]);
          expect(line).not.toContain("\n");
          expect(JSON.parse(line)).toEqual(event);
          expect(JSON.parse(line).elapsedMs).toBeGreaterThan(0);
        }
      }
      const graph = commands[0]![commands[0]!.indexOf("-filter_complex") + 1]!;
      expect(graph.match(/drawtext=/g) ?? []).toHaveLength(shape === "labelled" ? 2 : 0);
      const paths = commands[0]!.filter((arg) => arg.startsWith(join(dir, "direct-")));
      expect(paths).toHaveLength(reconnect || screen ? 5 : 4);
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

function lumaFrames(path: string, area: string, stat = "YAVG") {
  const frames = media("ffmpeg", ["-v", "error", "-i", path, "-vf",
    `crop=${area},signalstats,metadata=print:key=lavfi.signalstats.${stat}:file=-`, "-an", "-f", "null", "-"]);
  return [...frames.matchAll(new RegExp(`${stat}=([0-9.]+)`, "g"))].map(([, value]) => Number(value));
}
