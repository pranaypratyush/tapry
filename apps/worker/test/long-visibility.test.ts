import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CancelledError, withCancel } from "../src/ffmpeg.js";
import { combinedOverlays } from "../src/combined-visibility.js";
import { canDirectCompose, renderRecording, type TrackInput } from "../src/pipeline.js";
import { detectSpeech, speakerShots, type Interval } from "../src/speaker.js";

vi.mock("../src/speaker.js", async (base) => ({
  ...await base<typeof import("../src/speaker.js")>(), detectSpeech: vi.fn(),
}));
vi.mock("../src/combined-visibility.js", async (base) => {
  const actual = await base<typeof import("../src/combined-visibility.js")>();
  return { ...actual, combinedOverlays: vi.fn(actual.combinedOverlays) };
});

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(detectSpeech).mockReset();
  vi.mocked(combinedOverlays).mockClear();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const media = (args: string[]) => execFileSync("ffmpeg", ["-v", "error", ...args], { timeout: 20000 });
const hasFfmpeg = (() => {
  try {
    media(["-version"]);
    execFileSync("ffprobe", ["-version"]);
    return true;
  } catch { return false; }
})();

async function fixture(legacyHelp: boolean | "deprecated" | "failed" | "missing" | "snapshot" | "version-error" | "storage" | "cancel" = false) {
  const dir = await mkdtemp(join(tmpdir(), "tapry-long-visibility-"));
  dirs.push(dir);
  const tracks: TrackInput[] = [];
  const original = (id: string, participantId: string, kind: TrackInput["kind"], source: string, codec: string) => {
    const rawPath = join(dir, `${id}.webm`);
    media(["-f", "lavfi", "-i", source, "-c:" + (kind === "audio" ? "a" : "v"), codec, rawPath]);
    tracks.push({ trackId: id, participantId, participantName: participantId, kind, rawPath, offsetMs: 0 });
  };
  for (const [id, color] of [["a", "0x404040"], ["b", "0xB0B0B0"]] as const) {
    original(id, id, "video", `color=c=${color}:s=160x90:r=24:d=1`, "libvpx-vp9");
    original(`${id}-mic`, id, "audio", "sine=frequency=701:sample_rate=48000:d=1", "libopus");
  }
  const trace = join(dir, "argv.jsonl"), ffmpeg = join(dir, "ffmpeg.cjs");
  await writeFile(ffmpeg, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + "\\n");
const helpMode = ${JSON.stringify(legacyHelp)};
if (args.includes("-h") && helpMode === true) { process.stdout.write("-filter_complex_script filename read graph from file\\n"); process.exit(0); }
if (args.includes("-h") && helpMode === "deprecated") { process.stdout.write("-filter_complex_script filename deprecated, use -/filter_complex instead\\n"); process.exit(0); }
if (args.includes("-h") && (helpMode === "storage" || helpMode === "cancel")) {
  require("node:fs").writeFileSync(${JSON.stringify(join(dir, "help-entered"))}, "ready");
  if (helpMode === "storage") { process.stderr.write("No space left on device\\n"); process.exit(28); }
  setInterval(() => {}, 1000); return;
}
if (args.includes("-h") && (helpMode === "failed" || helpMode === "version-error")) process.exit(1);
if (args.includes("-version") && helpMode === "version-error") { process.stderr.write("unsupported probe\\n"); process.exit(1); }
if (args.includes("-h") && (helpMode === "missing" || helpMode === "snapshot")) { process.stdout.write("no options\\n"); process.exit(0); }
if (args.includes("-version") && helpMode === "snapshot") { process.stdout.write("ffmpeg version N-118385-g0225fe857d\\n"); process.exit(0); }
if (args.includes("-version") && (helpMode === "failed" || helpMode === "missing")) { process.stdout.write("ffmpeg version 5.1.9\\n"); process.exit(0); }
if ((helpMode === true || helpMode === "failed" || helpMode === "missing") && args.includes("-filter_complex_script")) args[args.indexOf("-filter_complex_script")] = "-/filter_complex";
for (let i = 0; i < args.length - 1; i++) if (args[i] === "-t") args[i + 1] = "5.25";
const result = spawnSync("ffmpeg", args, { stdio: "inherit" });
process.exit(result.status ?? 2);
`, { mode: 0o700 });
  const opts = { ffmpeg, ffprobe: "ffprobe", workDir: dir, frameRate: "24" as const, videoQuality: "720p" as const,
    font: null, availableParallelism: () => 4 };
  const commands = async () => (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  return { dir, opts, tracks, original, commands };
}

function luma(path: string, crop = "2:2:100:100") {
  const frames = media(["-i", path, "-vf", `crop=${crop}`, "-an", "-pix_fmt", "yuv420p",
    "-c:v", "rawvideo", "-threads:v", "1", "-f", "rawvideo", "-"]);
  expect(frames.length).toBe(126 * 6);
  return (indices: number[]) => indices.map((frame) => frames[frame * 6]);
}

function termsByOverlay(command: string[]) {
  const graph = command[command.indexOf("-filter_complex") + 1]!;
  return [...graph.matchAll(/:enable='([^']+)'/g)].map(([, when]) => when!.match(/between\(t,/g)!.length);
}

it.skipIf(!hasFfmpeg).each([
  { mode: "short", turns: 4, direct: false },
  { mode: "conventional", turns: 600, direct: false },
  { mode: "direct", turns: 720, direct: true },
])("renders the $mode speaker plan with inclusive cut frames", async ({ mode, turns, direct }) => {
  const { dir, opts, tracks, commands } = await fixture();
  const speech = new Map<string, Interval[]>([["a", []], ["b", []]]);
  for (let i = 0; i < turns; i++) speech.get(i % 2 ? "b" : "a")!.push([i * 2.5, (i + 1) * 2.5]);
  // Supply the same two speakers again if the direct attempt retries conventionally.
  let microphone = 0;
  vi.mocked(detectSpeech).mockImplementation(async () => speech.get(microphone++ % 2 ? "b" : "a")!);
  const durationMs = turns * 2500;
  const shots = speakerShots(speech, durationMs / 1000, new Set(["a", "b"]));
  expect(shots).toHaveLength(turns);
  vi.stubEnv("DIRECT_COMPOSITION", direct ? "true" : undefined);
  const options = { ...opts, durationMs, combinedLayout: "speaker" as const, onDirectCompositionFallback: vi.fn() };
  if (direct) {
    expect(durationMs).toBe(1_800_000);
    expect(await canDirectCompose(tracks, options)).toBe(true);
  }
  const files = await renderRecording(tracks, options);
  expect(options.onDirectCompositionFallback).not.toHaveBeenCalled();
  expect(files).toHaveLength(5);
  expect(files.at(-1)!.path.includes("/direct-")).toBe(direct);
  const calls = await commands();
  expect(termsByOverlay(calls.at(-1)!)).toEqual([turns / 2, turns / 2]);
  // Check every actual FFmpeg interval, including the last shot far beyond the output cap.
  if (mode === "conventional") {
    const command = calls.at(-1)!;
    const graph = command[command.indexOf("-filter_complex") + 1]!;
    const expressions = [...graph.matchAll(/:enable='([^']+)'/g)].map((match) => match[1]!);
    for (const [index, id] of ["a", "b"].entries()) {
      const expected = shots.filter((shot) => shot.id === id).map(({ start, end }) =>
        `between(t,${Math.round(start * 1000) / 1000},${Math.round(end * 1000) / 1000})`);
      expect(expressions[index]!.match(/between\(t,[^)]*\)/g)).toEqual(expected);
    }
  }
  // At a shared endpoint the second overlay still covers the returning first speaker.
  const sampled = luma(files.at(-1)!.path)([59, 60, 61, 119, 120, 121]);
  expect(sampled).toEqual([71, 167, 167, 167, 167, 71]);
  const digest = createHash("sha256").update(JSON.stringify(calls).replaceAll(dir, "$fixture")).digest("hex");
  if (mode === "short") expect(digest).toBe("759422cc5ae55e0245e164678efa80e42c6748730fa759b594c801b0c4924734");
  console.info("Speaker graph", JSON.stringify({ mode, turns, sampled, digest,
    graphBytes: Buffer.byteLength(calls.at(-1)![calls.at(-1)!.indexOf("-filter_complex") + 1]!) }));
}, 60000);

it.skipIf(!hasFfmpeg)("renders a conventional screen and PiP with 101 intervals", async () => {
  const { opts, tracks, original, commands } = await fixture();
  original("screen", "a", "screen", "color=c=gray:s=160x90:r=24:d=1", "libvpx-vp9");
  const intervals: Interval[] = [[0.5, 1], [1.5, 2],
    ...Array.from({ length: 99 }, (_, i): Interval => [3 + 2 * i, 3.5 + 2 * i])];
  const actual = await vi.importActual<typeof import("../src/combined-visibility.js")>("../src/combined-visibility.js");
  // Exercise real overlay generation and FFmpeg without encoding 101 individual pieces.
  vi.mocked(combinedOverlays).mockImplementationOnce((shots, sources, pip) =>
    actual.combinedOverlays(shots, sources.map((source) => source.kind === "screen" ? { ...source, intervals } : source), pip));
  vi.stubEnv("DIRECT_COMPOSITION", undefined);
  const files = await renderRecording(tracks, { ...opts, durationMs: 205_000 });
  expect(files).toHaveLength(6);
  const command = (await commands()).at(-1)!;
  expect(termsByOverlay(command)).toEqual([101, 101]);
  const frames = [11, 12, 24, 25, 35, 36, 48, 49];
  const scene = luma(files.at(-1)!.path)(frames);
  const pip = luma(files.at(-1)!.path, "2:2:1550:864")(frames);
  expect(scene).toEqual([16, 126, 126, 16, 16, 126, 126, 16]);
  expect(pip).toEqual([16, 71, 71, 16, 16, 71, 71, 16]);
  console.info("Screen graph", JSON.stringify({ intervals: intervals.length, frames, scene, pip,
    graphBytes: Buffer.byteLength(command[command.indexOf("-filter_complex") + 1]!) }));
}, 60000);

it.skipIf(!hasFfmpeg).each([false, true, "deprecated", "failed", "missing", "snapshot"] as const)("renders a 6000-shot conventional speaker graph from a file (legacy help: %s)", async (legacyHelp) => {
  const { dir, opts, tracks, commands } = await fixture(legacyHelp);
  const turns = 6000;
  const speech = new Map<string, Interval[]>([["a", []], ["b", []]]);
  for (let i = 0; i < turns; i++) speech.get(i % 2 ? "b" : "a")!.push([i * 2.5, (i + 1) * 2.5]);
  let microphone = 0;
  vi.mocked(detectSpeech).mockImplementation(async () => speech.get(microphone++ % 2 ? "b" : "a")!);
  expect(speakerShots(speech, turns * 2.5, new Set(["a", "b"]))).toHaveLength(turns);
  vi.stubEnv("DIRECT_COMPOSITION", undefined);
  const files = await renderRecording(tracks, { ...opts, durationMs: turns * 2500, combinedLayout: "speaker" });
  expect(files).toHaveLength(5);
  const calls = await commands();
  const command = calls.at(-1)!;
  const optionIndex = Math.max(command.indexOf("-filter_complex_script"), command.indexOf("-/filter_complex"));
  expect(optionIndex).toBeGreaterThan(-1);
  expect(command[optionIndex]).toBe(legacyHelp === true || legacyHelp === "failed" || legacyHelp === "missing" ? "-filter_complex_script" : "-/filter_complex");
  expect(command).not.toContain("-filter_complex");
  const scriptPath = command[optionIndex + 1]!;
  expect(scriptPath.startsWith(`${dir}/`)).toBe(true);
  const graph = await readFile(scriptPath, "utf8");
  expect(Buffer.byteLength(graph)).toBeGreaterThan(131071);
  expect((graph.match(/between\(t,/g) ?? [])).toHaveLength(turns);
  if (legacyHelp === false && process.env.R6_F2_EVIDENCE) {
    const evidence = process.env.R6_F2_EVIDENCE;
    await mkdir(evidence, { recursive: true });
    await copyFile(scriptPath, join(evidence, "combined-filter.txt"));
    for (let i = 0; i < command.length - 1; i++) if (command[i] === "-i") {
      const input = command[i + 1]!;
      await copyFile(input, join(evidence, input.split("/").at(-1)!));
    }
    await writeFile(join(evidence, "argv.json"), JSON.stringify(command, null, 2));
  }
  expect(luma(files.at(-1)!.path)([59, 60, 61, 119, 120, 121])).toEqual([71, 167, 167, 167, 167, 71]);
  await rm(dir, { recursive: true, force: true });
  await expect(readFile(scriptPath)).rejects.toMatchObject({ code: "ENOENT" });
}, 120000);

it.skipIf(!hasFfmpeg).each([false, "snapshot"] as const)("uses a script for an oversized direct graph (snapshot: %s)", async (snapshot) => {
  const { opts, tracks, commands } = await fixture(snapshot);
  let mic = 0;
  vi.mocked(detectSpeech).mockImplementation(async () => mic++ % 2 ? [[3, 6.25]] : [[0, 3]]);
  const actual = await vi.importActual<typeof import("../src/combined-visibility.js")>("../src/combined-visibility.js");
  vi.mocked(combinedOverlays).mockImplementationOnce((shots, sources, pip) => {
    const overlays = actual.combinedOverlays(shots, sources, pip);
    expect(overlays.length).toBeGreaterThan(0);
    return overlays.map((overlay, index) => index ? overlay : { ...overlay, active: Array.from({ length: 6000 }, (_, i) => [i * 2.5, (i + 1) * 2.5] as const) });
  });
  vi.stubEnv("DIRECT_COMPOSITION", "true");
  const fallback = vi.fn();
  const files = await renderRecording(tracks, { ...opts, durationMs: 6250, combinedLayout: "speaker", onDirectCompositionFallback: fallback });
  expect(fallback).not.toHaveBeenCalled();
  expect(files.at(-1)!.path).toContain("/direct-");
  const calls = await commands();
  expect(calls.some((args) => args.includes("-/filter_complex"))).toBe(true);
}, 120000);

it.skipIf(!hasFfmpeg).each(["storage", "cancel"] as const)("propagates %s during long-graph capability detection", async (mode) => {
  const { dir, opts, tracks } = await fixture(mode);
  const speech = new Map<string, Interval[]>([["a", []], ["b", []]]);
  for (let i = 0; i < 6000; i++) speech.get(i % 2 ? "b" : "a")!.push([i * 2.5, (i + 1) * 2.5]);
  let mic = 0;
  vi.mocked(detectSpeech).mockImplementation(async () => speech.get(mic++ % 2 ? "b" : "a")!);
  vi.stubEnv("DIRECT_COMPOSITION", undefined);
  const controller = new AbortController();
  const settled = withCancel(controller.signal, () => renderRecording(tracks, { ...opts, durationMs: 15_000_000, combinedLayout: "speaker" })).catch((err: unknown) => err);
  try {
    await vi.waitFor(async () => expect(await readFile(join(dir, "help-entered"), "utf8")).toBe("ready"), { timeout: 15000 });
  } finally { if (mode === "cancel") controller.abort(); }
  const error = await settled;
  if (mode === "cancel") expect(error).toBeInstanceOf(CancelledError);
  else expect(error).toMatchObject({ stderrTail: expect.stringContaining("No space left on device") });
}, 60000);

it.skipIf(!hasFfmpeg)("propagates storage failure during direct graph script detection", async () => {
  const { opts, tracks } = await fixture("storage");
  let mic = 0;
  vi.mocked(detectSpeech).mockImplementation(async () => mic++ % 2 ? [[3, 6.25]] : [[0, 3]]);
  const actual = await vi.importActual<typeof import("../src/combined-visibility.js")>("../src/combined-visibility.js");
  vi.mocked(combinedOverlays).mockImplementationOnce((shots, sources, pip) => {
    const overlays = actual.combinedOverlays(shots, sources, pip);
    expect(overlays.length).toBeGreaterThan(0);
    return overlays.map((overlay, index) => index ? overlay : { ...overlay, active: Array.from({ length: 6000 }, (_, i) => [i * 2.5, (i + 1) * 2.5] as const) });
  });
  vi.stubEnv("DIRECT_COMPOSITION", "true");
  const fallback = vi.fn();
  await expect(renderRecording(tracks, { ...opts, durationMs: 6250, combinedLayout: "speaker", onDirectCompositionFallback: fallback }))
    .rejects.toMatchObject({ stderrTail: expect.stringContaining("No space left on device") });
  expect(fallback).not.toHaveBeenCalled();
}, 60000);

it.skipIf(!hasFfmpeg)("falls back on non-storage direct script version failure", async () => {
  const { opts, tracks } = await fixture("version-error");
  let mic = 0;
  vi.mocked(detectSpeech).mockImplementation(async () => mic++ % 2 ? [[3, 6.25]] : [[0, 3]]);
  const actual = await vi.importActual<typeof import("../src/combined-visibility.js")>("../src/combined-visibility.js");
  vi.mocked(combinedOverlays).mockImplementationOnce((shots, sources, pip) => {
    const overlays = actual.combinedOverlays(shots, sources, pip);
    expect(overlays.length).toBeGreaterThan(0);
    return overlays.map((overlay, index) => index ? overlay : { ...overlay, active: Array.from({ length: 6000 }, (_, i) => [i * 2.5, (i + 1) * 2.5] as const) });
  });
  vi.stubEnv("DIRECT_COMPOSITION", "true");
  const fallback = vi.fn();
  const files = await renderRecording(tracks, { ...opts, durationMs: 6250, combinedLayout: "speaker", onDirectCompositionFallback: fallback });
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(files.at(-1)!.path).toContain("/conventional-");
}, 60000);
