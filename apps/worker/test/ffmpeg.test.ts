import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FfmpegError,
  probeDurationMs,
  probeFrameTimesMs,
  probeStreams,
  probeVideoHeight,
  run,
} from "../src/ffmpeg.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

function stubChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(() => true),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

afterEach(() => {
  vi.useRealTimers();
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

describe("ffprobe", () => {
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

  it("returns sorted frame times for an unfinished track with out-of-order packets", async () => {
    const child = stubChild();
    const result = probeFrameTimesMs("ffprobe", "unfinished.webm");
    child.stdout.emit("data", Buffer.from("9.033333\n9.000000\nN/A\n9.016667\n"));
    child.emit("close", 0, null);

    await expect(result).resolves.toEqual([9000, 9017, 9033]);
  });
});
