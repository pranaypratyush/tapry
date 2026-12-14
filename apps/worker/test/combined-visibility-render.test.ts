import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FfmpegError, run } from "../src/ffmpeg.js";
import { renderRecording, type PipelineOptions, type TrackInput } from "../src/pipeline.js";

// Stand in for the external executables. The real pipeline computes speech cuts and emits the command.
vi.mock("../src/ffmpeg.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/ffmpeg.js")>(),
  probeDurationMs: async () => 40_000,
  probeFrameTimesMs: async () => [],
  probeStreams: async () => ["video"],
  probeVideoHeight: async () => null,
  run: vi.fn<typeof run>(),
}));

const silenceReports = new Map<string, string>();
const directories: string[] = [];
const ffmpeg = vi.mocked(run);

afterEach(async () => {
  ffmpeg.mockReset();
  silenceReports.clear();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

function track(participantId: string, kind: TrackInput["kind"], offsetMs = 0, endOffsetMs?: number): TrackInput {
  const trackId = `${participantId}-${kind}${offsetMs ? `-${offsetMs}` : ""}`;
  return { trackId, participantId, participantName: participantId, kind, rawPath: `${trackId}.webm`, offsetMs, endOffsetMs };
}

async function combined(tracks: TrackInput[], options: Partial<PipelineOptions> = {}) {
  const workDir = await mkdtemp(join(tmpdir(), "tapry-visibility-"));
  directories.push(workDir);
  ffmpeg.mockImplementation(async (_bin, args) => {
    if (args.includes("failed-video.webm")) throw new FfmpegError("camera unreadable", "fixture");
    const input = basename(args[args.indexOf("-i") + 1]!);
    if (args.some((arg) => arg.startsWith("silencedetect="))) {
      const report = silenceReports.get(input);
      if (report === undefined) throw new FfmpegError("speech detection failed", "fixture");
      return report;
    }
    return "";
  });

  const outputs = await renderRecording(tracks, {
    ffmpeg: "ffmpeg", ffprobe: "ffprobe", workDir, durationMs: 40_000,
    videoQuality: "720p", combinedLayout: "speaker", font: null, ...options,
  });
  expect(outputs.at(-1)?.path).toBe(join(workDir, "combined.mp4"));
  const command = ffmpeg.mock.calls.find(([, args]) => args.at(-1) === join(workDir, "combined.mp4"))![1];
  const graph = command[command.indexOf("-filter_complex") + 1]!;
  const inputs = command.flatMap((arg, i) => arg === "-i" ? [basename(command[i + 1]!)] : []);
  return { command, graph, inputs, workDir };
}

/** Read the emitted overlay chain, evaluating the inclusive FFmpeg ranges at a sample pixel. */
function ownerAt(graph: string, inputs: string[], t: number, x = 1, y = 1) {
  const sources = new Map<string, { path: string; w: number; h: number }>();
  let owner = "grid";
  for (const filter of graph.split(";")) {
    const source = /^\[(\d+):v\]scale=(\d+):(\d+):.*\[(\w+)\]$/.exec(filter);
    if (source) sources.set(source[4]!, { path: inputs[Number(source[1])]!, w: Number(source[2]), h: Number(source[3]) });
    const overlay = /^\[\w+\]\[(\w+)\]overlay=x=(\d+):y=(\d+):shortest=0:enable='([^']+)'\[\w+\]$/.exec(filter);
    if (!overlay) continue;
    const [, label, left, top, enabled] = overlay;
    const { path, w, h } = sources.get(label!)!;
    const intervals = [...enabled!.matchAll(/between\(t,([\d.]+),([\d.]+)\)/g)];
    expect(intervals.map(([term]) => term).join("+")).toBe(enabled);
    if (x >= Number(left) && x < Number(left) + w && y >= Number(top) && y < Number(top) + h &&
        intervals.some(([, a, b]) => Number(a) <= t && t <= Number(b))) owner = path;
  }
  return owner;
}

it("emits closed speaker and share ranges around the moving-fixture cues", async () => {
  const cameras = ["camera1", "camera2", "camera3", "camera4"];
  silenceReports.set("camera1-audio.wav", "lavfi.silence_start=10");
  silenceReports.set("camera2-audio.wav", "lavfi.silence_start=0\nlavfi.silence_end=10\nlavfi.silence_start=20");
  silenceReports.set("camera3-audio.wav", "lavfi.silence_start=0\nlavfi.silence_end=20\nlavfi.silence_start=30");
  silenceReports.set("camera4-audio.wav", "lavfi.silence_start=0\nlavfi.silence_end=30");
  const { graph, inputs, command, workDir } = await combined([
    ...cameras.flatMap((id) => [track(id, "video"), track(id, "audio")]),
    track("camera2", "video", 25_000),
    track("camera2", "screen", 12_000, 28_000),
  ], { font: "/font.ttf", nameLabels: true });

  const times = [9.999, 10, 11.999, 12, 20, 25, 28, 28.001, 30];
  const expected = [
    "camera1-video.mp4", "camera2-video.mp4", "camera2-video.mp4", "camera2-screen-12000.mp4",
    "camera2-screen-12000.mp4", "camera2-screen-12000.mp4", "camera2-screen-12000.mp4",
    "camera3-video.mp4", "camera4-video.mp4",
  ];
  const visible = (filters: string) => times.map((t) => ownerAt(filters, inputs, t));
  expect(visible(graph)).toEqual(expected);
  expect([12, 25, 28].map((t) => ownerAt(graph, inputs, t, 1700, 950))).toEqual([
    "camera2-video.mp4", "camera2-video.mp4", "camera2-video.mp4",
  ]);
  expect(ffmpeg.mock.calls.some(([, args]) => args.includes("camera2-video-25000.webm") &&
    args.some((arg) => arg.includes("start_duration=25.000")))).toBe(true);
  expect(ffmpeg.mock.calls.some(([, args]) => args.includes("camera2-screen-12000.webm") &&
    args.some((arg) => arg.includes("drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='gte(t,28.000)'")))).toBe(true);
  const filters = graph.split(";");
  expect(filters.filter((filter) => filter.includes("label-full-"))).toHaveLength(cameras.length);
  for (const [slot, camera] of cameras.entries()) {
    const speaker = filters.find((filter) => filter.endsWith(`[f${slot}]`));
    const labelPath = join(workDir, `label-full-${slot}.txt`);
    expect(speaker, "speaker fits into the full frame with tile-colour padding").toContain(
      "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0x202020,setsar=1,drawtext=",
    );
    expect(speaker, "speaker label uses its full-frame slot and height").toContain(
      `fontfile='/font.ttf':textfile='${labelPath}':expansion=none:fontcolor=white:fontsize=37:`,
    );
    expect(await readFile(labelPath, "utf8")).toBe(camera);
  }
  expect(graph).toContain("scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[s0]");
  expect(graph).toContain("scale=352:198:force_original_aspect_ratio=decrease,pad=352:198:(ow-iw)/2:(oh-ih)/2:color=0x202020,setsar=1[p0]");
  expect(graph).toContain("[cs0][p0]overlay=x=1540:y=854:shortest=0:enable='between(t,12,28)'[cp0]");
  expect(command.slice(command.indexOf("-map"), command.indexOf("-c:v"))).toEqual([
    "-map", "[cp0]", "-map", "[a]", "-c:a", "aac", "-aac_coder", "fast", "-b:a", "192k", "-t", "40.000",
  ]);

  // Independent controls use the same captured graph. Alter only the share end or the share's layer.
  const lateEnd = graph.replace("between(t,12,28)'[cs0]", "between(t,12,28.1)'[cs0]");
  expect(visible(lateEnd)[7]).toBe("camera2-screen-12000.mp4");
  expect(visible(lateEnd)).not.toEqual(expected);
  const shareSource = graph.split(";").find((filter) => filter.endsWith("[s0]"))!;
  const shareOverlay = "[cf3][s0]overlay=x=0:y=0:shortest=0:enable='between(t,12,28)'[cs0]";
  const shareBelow = graph
    .replace(`${shareSource};${shareOverlay};`, "")
    .replace("[c3][f0]", `${shareSource};${shareOverlay.replace("[cf3]", "[c3]")};[cs0][f0]`)
    .replace("[cs0][p0]", "[cf3][p0]");
  expect(visible(shareBelow)[4]).toBe("camera3-video.mp4");
  expect(visible(shareBelow)).not.toEqual(expected);
});

it("reuses the first speaker layer on a return, puts later shares on top, and renders the logo last", async () => {
  silenceReports.set("a-audio.wav", "lavfi.silence_start=10\nlavfi.silence_end=20\nlavfi.silence_start=30");
  silenceReports.set("b-audio.wav", "lavfi.silence_start=0\nlavfi.silence_end=10\nlavfi.silence_start=20");
  const onSkipped = vi.fn();
  const { graph, inputs, workDir } = await combined([
    track("b", "video"), track("b", "audio"), track("a", "video"), track("a", "audio"),
    track("a", "screen", 12_000, 28_000), track("a", "screen", 30_000, 31_000),
    track("failed", "video"), track("failed", "audio"), track("failed", "screen", 28_000, 29_000),
  ], { font: "/font.ttf", nameLabels: false, logoPath: "logo.png", onSkipped });

  expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({ trackId: "failed-video", kind: "video" }));
  expect(await readFile(join(workDir, "label-2.txt"), "utf8")).toBe("failed");
  expect(graph.match(/drawtext=/g)).toHaveLength(1);
  expect(graph).toContain("[c2][f0]overlay=x=0:y=0:shortest=0:enable='between(t,0,10)+between(t,20,31.4)'[cf0]");
  expect(graph).toContain("[cp0][s1]overlay=x=0:y=0:shortest=0:enable='between(t,28,29)'[cs1]");
  expect(graph).toContain("[cs1][logo]overlay=x=W-w-36:y=36:shortest=0[cl]");
  expect(inputs).toEqual([
    "b-video.mp4", "a-video.mp4", "a-video.mp4", "b-video.mp4", "a-screen-12000.mp4",
    "a-video.mp4", "failed-screen-28000.mp4", "logo.png", "b-audio.wav", "a-audio.wav", "failed-audio.wav",
  ]);
  expect([10, 20, 28, 29, 29.001, 30, 32].map((t) => ownerAt(graph, inputs, t, 1700, 950))).toEqual([
    "b-video.mp4", "a-video.mp4", "failed-screen-28000.mp4", "failed-screen-28000.mp4", "a-video.mp4", "a-video.mp4", "grid",
  ]);
  expect(ownerAt(graph, inputs, 20)).toBe("a-screen-12000.mp4");
  expect(ownerAt(graph, inputs, 30)).toBe("a-screen-12000.mp4");
});

it("leaves the grid when speech detection fails and never requests speech for grid layout", async () => {
  const tracks = [track("camera1", "video"), track("camera1", "audio"), track("audio-only", "audio")];
  const speaker = await combined(tracks);
  expect(speaker.graph).not.toContain(":enable=");
  expect(ffmpeg.mock.calls.some(([, args]) => args.some((arg) => arg.startsWith("silencedetect=")))).toBe(true);
  ffmpeg.mockClear();
  const grid = await combined(tracks, { combinedLayout: "grid" });
  expect(grid.graph).toBe(speaker.graph);
  expect(ffmpeg.mock.calls.some(([, args]) => args.some((arg) => arg.startsWith("silencedetect=")))).toBe(false);
});
