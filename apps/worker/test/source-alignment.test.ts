import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_FILTERS } from "@tapry/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FfmpegError, probeStreams, run } from "../src/ffmpeg.js";
import * as pipeline from "../src/pipeline.js";
import type { PipelineOptions, TrackInput } from "../src/pipeline.js";

// Exercise renderRecording through its actual pipeline and stop at the probe/command boundary.
// These tests check arguments and retries. The media suite checks decoded output.
vi.mock("../src/ffmpeg.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/ffmpeg.js")>(),
  probeDurationMs: vi.fn(async () => 40000),
  probeStreams: vi.fn(),
  run: vi.fn(),
}));

describe("source alignment plan", () => {
  it("keeps independent clocks, rounded starts and the screen cutoff", () => {
    const plan = pipeline.planSourceAlignment;
    expect(plan({ kind: "audio", offsetMs: -40.5, hasGaps: true }, false, "30")).toEqual({
      trimMs: 41, padMs: 0, audioClock: "timestamps", video: null,
    });
    expect(plan({ kind: "video", offsetMs: 25000.5 }, true, "30000/1001")).toEqual({
      trimMs: 0, padMs: 25001, audioClock: "samples", video: { fps: "30000/1001", end: "black" },
    });
    expect(plan({ kind: "screen", offsetMs: 12000, endOffsetMs: 27999.6 }, true, "30")).toEqual({
      trimMs: 0, padMs: 12000, audioClock: "samples", video: { fps: "30", end: "clone", blackFromMs: 27999.6 },
    });
    expect(plan({ kind: "screen", offsetMs: 0, endOffsetMs: -1 }, true, "30").video?.blackFromMs).toBe(0);
    expect(plan({ kind: "screen", offsetMs: 0 }, true, "30").video?.blackFromMs).toBeUndefined();
  });
});

describe("renderRecording alignment commands", () => {
  const samples = "aresample=48000,asetpts=N/SR/TB";
  const timestamps = "aresample=48000:async=1:first_pts=0";
  const clone = "tpad=stop=-1:stop_mode=clone";
  const black = "tpad=stop=-1:stop_mode=add:color=black";
  const frame = "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1";
  let opts: PipelineOptions;

  beforeEach(async () => {
    opts = {
      ffmpeg: "capture-ffmpeg-args", ffprobe: "fake-probe", font: null, videoQuality: "720p",
      workDir: await mkdtemp(join(tmpdir(), "tapry-source-alignment-")), durationMs: 40000,
    };
    vi.mocked(run).mockReset().mockResolvedValue("");
    vi.mocked(probeStreams).mockReset().mockResolvedValue(["video", "audio"]);
  });

  afterEach(async () => {
    await rm(opts.workDir, { recursive: true, force: true });
  });

  function track(trackId: string, kind: TrackInput["kind"], offsetMs: number, extra: Partial<TrackInput> = {}): TrackInput {
    return { trackId, kind, offsetMs, participantId: "guest", participantName: "Guest", rawPath: `${trackId}.webm`, ...extra };
  }

  function commands(out: string) {
    return vi.mocked(run).mock.calls.map(([, args]) => args).filter((args) => args.at(-1) === join(opts.workDir, out));
  }

  function flag(args: string[], key: string) {
    const i = args.indexOf(key);
    return i === -1 ? undefined : args[i + 1];
  }

  it("trims gapped audio by its timestamps and freezes an early single camera", async () => {
    await pipeline.renderRecording([track("mic", "audio", -40.5, { hasGaps: true }), track("camera", "video", -40.5)], opts);
    const [mic] = commands("mic.wav");
    const [camera] = commands("camera.mp4");
    expect(flag(mic!, "-af")).toBe(`${timestamps},atrim=start=0.041,asetpts=PTS-STARTPTS,apad`);
    expect(flag(camera!, "-af")).toBe(`${samples},atrim=start=0.041,asetpts=PTS-STARTPTS,apad`);
    expect(flag(camera!, "-vf")).toBe(`trim=start=0.041,setpts=PTS-STARTPTS,fps=30,${clone},scale=-2:720,format=yuv420p`);
    expect(flag(camera!, "-r")).toBe("30");
    expect(flag(camera!, "-t")).toBe("40.000");
  });

  it("keeps the 25 s rejoin black-padded, applies the 32 s look before padding and retries without it", async () => {
    opts.frameRate = "29.97";
    vi.mocked(run).mockImplementation(async (_bin, args) => {
      if (flag(args, "-vf")?.includes("eq=")) throw new FfmpegError("Unsupported filter", "eq");
      return "";
    });
    const onFilterFailed = vi.fn();
    const onSkipped = vi.fn();
    await pipeline.renderRecording([
      track("first", "video", 0),
      track("rejoin", "video", 25000, {
        hasGaps: true,
        filterSpans: [{ fromMs: 32000, toMs: 34000, filters: { ...NO_FILTERS, brightness: 1, mirrored: true } }],
      }),
    ], { ...opts, onFilterFailed, onSkipped });
    const [first] = commands("first.part.mp4");
    expect(flag(first!, "-vf")).toBe(`fps=30000/1001,${black},${frame},format=yuv420p`);
    const attempts = commands("rejoin.part.mp4");
    const aligned = `fps=30000/1001,tpad=start_duration=25.000:start_mode=add:color=black,${black},${frame}`;
    expect(attempts.map((args) => flag(args, "-vf"))).toEqual([
      `eq=brightness=0.04:contrast=1.03:gamma=1.15:saturation=1:enable='between(t,7.000,9.000)',${aligned},hflip=enable='between(t,32.000,34.000)',format=yuv420p`,
      `${aligned},format=yuv420p`,
    ]);
    const audio = `${timestamps},adelay=25000:all=1,apad`;
    expect(attempts.map((args) => flag(args, "-af"))).toEqual([audio, audio]);
    expect(attempts.map((args) => flag(args, "-r"))).toEqual(["30000/1001", "30000/1001"]);
    const [merge] = commands("first.mp4");
    expect(flag(merge!, "-filter_complex")).toBe("[0:v][1:v]blend=all_mode=lighten[v1];[0:a][1:a]amix=inputs=2:normalize=0:dropout_transition=0[a]");
    expect(onFilterFailed.mock.calls).toEqual([[{ participantId: "guest", name: "Guest", kind: "video" }]]);
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it("holds the 12–28 s screen share until its cutoff and uses its interval for the combined overlay", async () => {
    vi.mocked(probeStreams).mockResolvedValue(["video"]);
    const outputs = await pipeline.renderRecording([track("share", "screen", 12000, { endOffsetMs: 27999.6 })], opts);
    const [piece] = commands("share.part.mp4");
    expect(flag(piece!, "-vf")).toBe(
      `fps=30,${clone},tpad=start_duration=12.000:start_mode=add:color=black,` +
      "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1," +
      "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='gte(t,28.000)',format=yuv420p",
    );
    expect(piece).toContain("-an");
    expect(outputs.find((o) => o.kind === "screen")?.intervals).toEqual([[12, 27999.6 / 1000]]);
    const [combined] = commands("combined.mp4");
    expect(flag(combined!, "-filter_complex")).toContain("overlay=x=0:y=0:shortest=0:enable='between(t,12,28)'");
  });
});
