import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { NO_FILTERS } from "@tapry/shared";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  CancelledError,
  FfmpegError,
  probeDurationMs,
  probeFrameTimesMs,
  probeStreams,
  probeVideoHeight,
  run,
  withCancel,
} from "../src/ffmpeg.js";
import { renderRecording } from "../src/pipeline.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
// Expose the real filesystem functions on a configurable object so tests can observe stat.
vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof fs>() }));

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(() => true),
  });
}

function stubChild() {
  const child = fakeChild();
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("binary output", () => {
  it("kills the child and rejects when stdout crosses its byte limit", async () => {
    const child = stubChild();
    const options = { timeoutMs: 10_000, maxOutputBytes: 4 };
    const result = run("ffmpeg", [], options);

    child.stdout.emit("data", Buffer.from("éé")); // Exactly four bytes.
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit("data", Buffer.from("a"));
    child.emit("close", 0, null); // A child can exit before the kill reaches it.

    await expect(result).rejects.toThrow(/output.*limit/i);
    await expect(result).rejects.toBeInstanceOf(FfmpegError);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });
});

describe.skipIf(process.platform === "win32")("binary process group", () => {
  it.each(["timeout", "cancel"] as const)("kills the group on %s", async (reason) => {
    vi.useFakeTimers();
    const child = Object.assign(stubChild(), { pid: 12345 });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const controller = new AbortController();
    const result = withCancel(controller.signal, () => run("ffmpeg", [], { timeoutMs: 50 }));

    if (reason === "timeout") vi.advanceTimersByTime(50);
    else controller.abort();
    child.emit("close", null, "SIGKILL");

    await expect(result).rejects.toBeInstanceOf(reason === "timeout" ? FfmpegError : CancelledError);
    expect(kill).toHaveBeenCalledWith(-12345, "SIGKILL");
    expect(spawn).toHaveBeenCalledWith("ffmpeg", [], expect.objectContaining({ detached: true }));
  });
});

describe("faststart watchdog", () => {
  const stallMs = 600;
  const deadlineMs = 6 * stallMs;
  let dir: string;
  let camera: string;
  let voice: string;
  let combined: string;
  let stat: MockInstance<typeof fs.stat>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    vi.stubEnv("FFMPEG_PROGRESS_TIMEOUT_MS", String(stallMs));
    dir = await mkdtemp(join(tmpdir(), "tapry-faststart-watchdog-"));
    camera = join(dir, "camera.mp4");
    voice = join(dir, "voice.wav");
    combined = join(dir, "combined.mp4");
    for (const file of [camera, voice, combined]) {
      await writeFile(file, "");
      const beforeEncode = new Date(Date.now() - stallMs);
      await utimes(file, beforeEncode, beforeEncode);
    }
    stat = vi.spyOn(fs, "stat");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  function start(args: string[], timeoutMs?: number, outputPaths?: string[]) {
    const child = stubChild();
    const result = run("ffmpeg", args, { watchProgress: true, timeoutMs, outputPaths });
    child.stderr.emit("data", Buffer.from("out_time_us=1000000\nprogress=continue\n"));
    return { child, result };
  }

  async function markWrite(file: string, offset = stallMs / 2) {
    const mtime = new Date(Date.now() + offset);
    await utimes(file, mtime, mtime);
  }

  async function advanceWindow() {
    stat.mockClear();
    await vi.advanceTimersByTimeAsync(stallMs);
    // Native stat completes independently of the fake clock. Let its continuations run.
    await Promise.allSettled(stat.mock.results.map(({ value }) => value));
    await setImmediate();
  }

  async function expectStall(child: ReturnType<typeof stubChild>, result: Promise<string>) {
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("close", null, "SIGKILL");
    await expect(result).rejects.toThrow(/output time did not advance for 600 ms/);
  }

  it("lets successive faststart outputs finish after progress falls silent", async () => {
    const { child, result } = start([
      "-movflags", "+faststart", camera, voice, "-movflags", "+faststart", combined, "-f", "null", "-",
    ], deadlineMs, [camera, voice, combined]);
    for (const file of [camera, combined, combined]) {
      await markWrite(file);
      await advanceWindow();
      expect(child.kill, `rewrite of ${file}`).not.toHaveBeenCalled();
    }
    child.emit("close", 0, null);
    await expect(result).resolves.toBe("");
  });

  it("kills a faststart trailer in the first window without a fresh write", async () => {
    const { child, result } = start(["-movflags", "+faststart", combined], deadlineMs);
    for (let window = 0; window < 3; window++) {
      await markWrite(combined);
      await advanceWindow();
      expect(child.kill).not.toHaveBeenCalled();
    }
    await advanceWindow();
    await expectStall(child, result);
  });

  it("requires an overall deadline before file activity can renew the watchdog", async () => {
    const { child, result } = start(["-movflags", "+faststart", combined]);
    await markWrite(combined);
    await advanceWindow();
    await expectStall(child, result);
  });

  it("ignores writes to an unrelated output between faststart files", async () => {
    const { child, result } = start([
      "-movflags", "+faststart", camera, voice, "-movflags", "+faststart", combined,
    ], deadlineMs, [camera, voice, combined]);
    await markWrite(voice);
    await advanceWindow();
    await expectStall(child, result);
  });

  it("rejects a future mtime as evidence of faststart activity", async () => {
    const { child, result } = start(["-movflags", "+faststart", combined], deadlineMs);
    await markWrite(combined, 2 * stallMs);
    await advanceWindow();
    await expectStall(child, result);
  });
});

describe("ffprobe", () => {
  it.each([
    ["duration", probeDurationMs, 64 * 1024],
    ["streams", probeStreams, 64 * 1024],
    ["video height", probeVideoHeight, 64 * 1024],
    ["frame times", probeFrameTimesMs, 32 * 1024 * 1024],
  ] as const)("caps %s probe stdout at its byte limit", async (_kind, probe, limit) => {
    const child = stubChild();
    const result = probe("ffprobe", "recording");
    const chunk = Buffer.alloc(64 * 1024, "0");
    for (let emitted = 0; emitted < limit; emitted += chunk.length) child.stdout.emit("data", chunk);
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit("data", Buffer.from("0"));
    child.emit("close", 0, null);

    const failure = await result.then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(FfmpegError);
    expect(failure).toHaveProperty("message", expect.stringMatching(/output limit/i));
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it.each([
    ["duration", probeDurationMs],
    ["streams", probeStreams],
    ["video height", probeVideoHeight],
    ["frame times", probeFrameTimesMs],
  ] as const)("kills a hung %s probe at its deadline", async (kind, probe) => {
    vi.useFakeTimers();
    const child = stubChild();
    const result = probe("ffprobe", "recording");
    const deadlineMs = kind === "frame times" ? 15 * 60_000 : 60_000;

    vi.advanceTimersByTime(deadlineMs - 1);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    if (child.kill.mock.calls.length > 0) child.emit("close", null, "SIGKILL");
    else child.emit("close", 0, null);

    await expect(result).rejects.toThrow(/timed out/i);
    await expect(result).rejects.toBeInstanceOf(FfmpegError);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("rejects an implausible packet rate even with no container duration", async () => {
    const child = stubChild();
    const result = probeFrameTimesMs("ffprobe", "unfinished.webm");
    child.stdout.emit("data", Buffer.from("9.000000\n".repeat(121)));
    child.emit("close", 0, null);

    await expect(result).rejects.toThrow(/packet rate/i);
    await expect(result).rejects.toBeInstanceOf(FfmpegError);
  });

  it("rejects over two million timestamps even below the byte and rate limits", async () => {
    const child = stubChild();
    const result = probeFrameTimesMs("ffprobe", "recording");
    child.stdout.emit("data", Buffer.from("30000.000000\n"));
    const chunk = Buffer.from("0.000000\n".repeat(1000));
    for (let i = 0; i < 2000; i++) child.stdout.emit("data", chunk);
    child.emit("close", 0, null);

    const failure = await result.then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(FfmpegError);
    expect(failure).toHaveProperty("message", expect.stringMatching(/2000000-packet limit/i));
  });

  it("accepts a short packet burst within one second of headroom", async () => {
    const child = stubChild();
    const result = probeFrameTimesMs("ffprobe", "recording");
    child.stdout.emit("data", Buffer.from("0.000000\n".repeat(119) + "0.100000\n"));
    child.emit("close", 0, null);

    const times = await result;
    expect(times).toHaveLength(120);
    expect(times.at(-1)).toBe(100);
  });

  it("returns sorted frame times for an unfinished track with out-of-order packets", async () => {
    const child = stubChild();
    const result = probeFrameTimesMs("ffprobe", "unfinished.webm");
    child.stdout.emit("data", Buffer.from("9.033333\n9.000000\nN/A\n9.016667\n"));
    child.emit("close", 0, null);

    await expect(result).resolves.toEqual([9000, 9017, 9033]);
  });
});

it("returns the restored audio when probing the cleaned WAV fails", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "tapry-cleaned-probe-"));
  const path = join(workDir, "mic.wav");
  let micProbes = 0;
  vi.mocked(spawn).mockImplementation((bin, args) => {
    const child = fakeChild();
    const command = args as readonly string[];
    const output = command.at(-1)!;
    queueMicrotask(() => {
      if (bin === "stub-ffprobe") {
        if (output === path && ++micProbes === 2) child.emit("close", 1, null);
        else {
          child.stdout.emit("data", Buffer.from("1.000000\n"));
          child.emit("close", 0, null);
        }
        return;
      }
      if (output.endsWith("delay-out.raw")) {
        for (const raw of command.filter((arg) => arg.endsWith(".raw"))) writeFileSync(raw, Buffer.alloc(2));
      } else {
        const cleaned = command.includes(join(workDir, "mic.original.wav"));
        writeFileSync(output, cleaned ? "cleaned" : "as recorded");
      }
      child.emit("close", 0, null);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });

  try {
    const onFilterFailed = vi.fn();
    const outputs = await renderRecording([{
      trackId: "mic", participantId: "guest", participantName: "Guest", kind: "audio",
      rawPath: join(workDir, "input.webm"), offsetMs: 0, filters: { ...NO_FILTERS, noiseRemoval: true },
    }], { ffmpeg: "stub-ffmpeg", ffprobe: "stub-ffprobe", workDir, durationMs: 1000, videoQuality: "720p", onFilterFailed });

    expect(onFilterFailed).toHaveBeenCalledWith({ participantId: "guest", name: "Guest", kind: "audio" });
    const audio = outputs.filter((output) => output.kind === "audio");
    expect(audio.map((output) => output.path)).toEqual([path]);
    expect(audio[0]?.durationMs).toBe(1000);
    expect(await readFile(path, "utf8")).toBe("as recorded");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

it("writes a conventional timed camera graph with many separate gaps to its own filter script", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "tapry-timed-camera-script-"));
  const packetTimes = Array.from({ length: 3600 }, (_, i) => `${2 * i}.000\n${2 * i}.100\n`).join("");
  vi.stubEnv("DIRECT_COMPOSITION", undefined);
  vi.mocked(spawn).mockImplementation((bin, args) => {
    const child = fakeChild();
    const command = args as readonly string[];
    queueMicrotask(() => {
      if (bin === "stub-ffprobe") {
        const result = command.includes("packet=pts_time") ? packetTimes :
          command.includes("stream=codec_type") ? "video\n" : "7200.000\n";
        child.stdout.emit("data", Buffer.from(result));
      } else if (command.includes("-h")) {
        child.stdout.emit("data", Buffer.from("  -filter_complex_script filename\n"));
      }
      child.emit("close", 0, null);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });

  try {
    const outputs = await renderRecording([{
      trackId: "cam", participantId: "guest", participantName: "Guest",
      kind: "video", rawPath: "camera.webm", offsetMs: 0, endOffsetMs: 7198100,
      filterSpans: [{ fromMs: 0, toMs: null, filters: { ...NO_FILTERS, background: "blur" } }],
      masks: [{ rawPath: "mask.webm", offsetMs: 0 }],
    }], { ffmpeg: "stub-ffmpeg", ffprobe: "stub-ffprobe", workDir, durationMs: 7200000, videoQuality: "720p", font: null });
    const script = join(workDir, "cam.mp4.filter.txt");
    const calls = vi.mocked(spawn).mock.calls.map(([, args]) => args as string[]);
    expect(calls.find((args) => args.at(-1) === join(workDir, "cam.mp4"))).toEqual(expect.arrayContaining(["-filter_complex_script", script, "[v]"]));
    const graph = await readFile(script, "utf8");
    expect(Buffer.byteLength(graph)).toBeGreaterThan(100000);
    expect(graph).toContain("between(t,0.100,2.000)");
    expect(graph).toContain("between(t,7196.100,7198.000)");
    expect(outputs.map(({ kind }) => kind)).toEqual(["video", "combined"]);
  } finally {
    vi.unstubAllEnvs();
    await rm(workDir, { recursive: true, force: true });
  }
});

it.each(["No space left on device", "Disk quota exceeded", "ENOSPC", "EDQUOT"])("classifies storage exhaustion in a FFmpeg message: %s", async (reason) => {
  const { isStorageFailure } = await import("../src/ffmpeg.js");
  expect(isStorageFailure(new FfmpegError(reason, ""))).toBe(true);
  expect(isStorageFailure(new FfmpegError("unreadable", "bad packet"))).toBe(false);
});

it.each(["probe", "encode"] as const)("does not treat disk exhaustion as an NVENC %s fallback", async (stage) => {
  const { canEncodeNvenc, runVideo } = await import("../src/video-encoder.js");
  const child = stubChild();
  const result = stage === "probe" ? canEncodeNvenc("ffmpeg") : runVideo("ffmpeg", ["-y", "out.mp4"], "h264_nvenc", 10000);
  child.stderr.emit("data", Buffer.from("No space left on device\n"));
  child.emit("close", 28, null);
  await expect(result).rejects.toMatchObject({ stderrTail: expect.stringContaining("No space left on device") });
});

it.each(["No space left on device", "Disk quota exceeded", "EDQUOT"])('ignores storage text in media tags: %s', async (title) => {
  const { isStorageFailure } = await import('../src/ffmpeg.js');
  const stderr = `Input #0, matroska,webm, from 'guest.webm':\n  Metadata:\n    title           : ${title}\n  Stream #0:0: Video: vp9\n    Metadata:\n      title           : harmless\n                      : ${title}\nError while decoding stream #0:0: Invalid data found when processing input`;
  expect(isStorageFailure(new FfmpegError('ffmpeg exited with 69', stderr))).toBe(false);
});

it('does not classify a metadata fragment at the truncated stderr boundary', async () => {
  const { isStorageFailure } = await import('../src/ffmpeg.js');
  const suffix = '\nError while decoding: invalid input\n';
  const partial = 'No space left on device' + 'x'.repeat(2000 - 'No space left on device'.length - suffix.length) + suffix;
  expect(partial).toHaveLength(2000);
  expect(isStorageFailure(new FfmpegError('ffmpeg exited with 69', partial))).toBe(false);
  expect(isStorageFailure(new FfmpegError('ffmpeg exited with 28', partial + 'Error writing trailer: No space left on device\n'))).toBe(true);
});

it.each([
  ['spaced key', '  Metadata:\n    my note         : No space left on device'],
  ['colon key', '  Metadata:\n    my:key         : No space left on device'],
  ['multiline value', '  Metadata:\n    strange key    : first\n                   : No space left on device'],
  ['chapter title', '  Chapters:\n    Chapter #0:0: start 0, end 1\n      Metadata:\n        title : No space left on device'],
  ['side data', '    Side data:\n      owner supplied : No space left on device'],
  ['description', '  Duration: No space left on device\n  Stream #0:0: No space left on device'],
])('ignores %s in FFmpeg descriptions', async (_kind, block) => {
  const { isStorageFailure } = await import('../src/ffmpeg.js');
  expect(isStorageFailure(new FfmpegError('ffmpeg exited with 69', `Input #0:\n${block}\nError decoding: Invalid data`))).toBe(false);
});

it.each([
  'av_interleaved_write_frame(): No space left on device',
  'Error writing trailer of X: No space left on device',
  '[out#0/mp4 @ 0x123] Error muxing a packet\nNo space left on device',
  'X: No space left on device',
])('retains a real storage diagnostic: %s', async (diagnostic) => {
  const { isStorageFailure } = await import('../src/ffmpeg.js');
  expect(isStorageFailure(new FfmpegError('ffmpeg exited with 28', `  Metadata:\n    title : ordinary\n${diagnostic}\n`))).toBe(true);
});

it('ignores a metadata continuation after the truncated first line', async () => {
  const { isStorageFailure } = await import('../src/ffmpeg.js');
  const suffix = '    my note : No space left on device\nError decoding: Invalid data\n';
  const stderr = 'x'.repeat(2000 - suffix.length - 1) + '\n' + suffix;
  expect(isStorageFailure(new FfmpegError('ffmpeg exited with 69', stderr))).toBe(false);
});
