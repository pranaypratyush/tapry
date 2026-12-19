import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FfmpegError, run } from "../src/ffmpeg.js";
import { runVideo, VideoEncodeError } from "../src/video-encoder.js";

describe.skipIf(process.platform === "win32")("FFmpeg encode progress", () => {
  let dir: string;
  let bin: string;
  const stallMs = 600;
  const deadlineMs = 3_000;
  const largeOutputBytes = 8 * 1024 ** 3;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tapry-ffmpeg-progress-"));
    bin = join(dir, "fake-ffmpeg");
    // Keep reporting frames even when output time stops advancing.
    await writeFile(bin, `#!${process.execPath}
const { closeSync, ftruncateSync, openSync, writeSync } = require("node:fs");
const trailer = process.argv.find((arg) => arg.startsWith("trailer-"));
if (trailer) {
  const out = process.argv.find((arg) => arg.endsWith(".mp4"));
  const fd = openSync(out, "w");
  // Sparse fixture: rewrite ranges of a large file without allocating gigabytes.
  ftruncateSync(fd, ${largeOutputBytes});
  writeSync(2, "out_time_us=1000000\\nprogress=continue\\n");
  let writes = 0;
  const rewrite = setInterval(() => {
    ++writes;
    writeSync(fd, Buffer.from("mdat"), 0, 4, 1024 ** 2 * writes);
    if (trailer !== "trailer-active" && writes === 15) {
      clearInterval(rewrite);
      if (trailer === "trailer-freezes") {
        setInterval(() => {}, 100);
      } else {
        writeSync(fd, Buffer.from("moov"), 0, 4, 0);
        closeSync(fd);
        writeSync(2, "out_time_us=1000000\\nprogress=end\\n");
      }
    }
  }, 100);
  return;
}
const moves = process.argv.includes("moves");
const startupTicks = process.argv.includes("slow-start") ? 18 : 0;
let tick = 0;
writeSync(2, "decoder retained evidence\\n");
const timer = setInterval(() => {
  ++tick;
  const outTime = tick <= startupTicks ? 0 : moves ? (tick - startupTicks) * 1_000 : 1_000;
  const report = "frame=" + tick + "\\nout_time_us=" + outTime + "\\nprogress=continue\\n";
  writeSync(2, report.repeat(25));
  if (moves && tick === startupTicks + 22) clearInterval(timer);
}, 50);
`, { mode: 0o700 });
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => vi.stubEnv("FFMPEG_PROGRESS_TIMEOUT_MS", String(stallMs)));
  afterEach(() => vi.unstubAllEnvs());

  it("fails a stalled CPU encode before its command deadline", async () => {
    const result = runVideo(bin, ["stuck"], "libx264", deadlineMs);
    await expect(result).rejects.toBeInstanceOf(FfmpegError);
    await expect(result).rejects.toThrow(/output time did not advance for 600 ms/);
  });

  it("keeps diagnostic stderr even when progress would fill the tail", async () => {
    await expect(runVideo(bin, ["stuck"], "libx264", deadlineMs)).rejects.toMatchObject({
      stderrTail: "decoder retained evidence\n",
    });
  });

  it("lets a slow but advancing encode finish", async () => {
    // The fixture emits more than 1 s of updates, longer than the stall window.
    await expect(runVideo(bin, ["moves"], "libx264", deadlineMs)).resolves.toBeUndefined();
  });

  it("leaves a slow lead-in to the overall command deadline", async () => {
    await expect(runVideo(bin, ["moves", "slow-start"], "libx264", deadlineMs)).resolves.toBeUndefined();
  });

  it("lets a silent faststart trailer rewrite a large file in place", async () => {
    const out = join(dir, "rewritten.mp4");
    await expect(runVideo(bin, ["trailer-finishes", "-movflags", "+faststart", out], "libx264", deadlineMs)).resolves.toBeUndefined();
    expect((await stat(out)).size).toBe(largeOutputBytes);
    const file = await open(out);
    try {
      const header = Buffer.alloc(4);
      await file.read(header, 0, header.length, 0);
      expect(header.toString()).toBe("moov");
    } finally {
      await file.close();
    }
  });

  it("kills a faststart trailer when the rewrite stops making progress", async () => {
    const out = join(dir, "frozen.mp4");
    await expect(runVideo(bin, ["trailer-freezes", "-movflags", "+faststart", out], "libx264", deadlineMs))
      .rejects.toThrow(/output time did not advance for 600 ms/);
    const file = await open(out);
    try {
      const block = Buffer.alloc(4);
      await file.read(block, 0, block.length, 15 * 1024 ** 2);
      expect(block.toString()).toBe("mdat");
    } finally {
      await file.close();
    }
  });

  it("keeps the command deadline for an active faststart output in a multi-output command", async () => {
    const wav = join(dir, "voice.wav");
    const mp4 = join(dir, "active.mp4");
    await expect(run(bin, ["trailer-active", wav, "-movflags", "+faststart", mp4, "-f", "null", "-"], {
      watchProgress: true, outputPaths: [wav, mp4], timeoutMs: 1_500,
    })).rejects.toThrow(/timed out after 1500 ms/);
  });

  it("does not grant extra time for file activity on ordinary encodes", async () => {
    const out = join(dir, "ordinary.mp4");
    await expect(runVideo(bin, ["trailer-active", out], "libx264", deadlineMs))
      .rejects.toThrow(/output time did not advance for 600 ms/);
  });

  it("classifies a stalled NVENC encode as a hardware failure", async () => {
    const result = runVideo(bin, ["stuck"], "h264_nvenc", deadlineMs);
    await expect(result).rejects.toBeInstanceOf(VideoEncodeError);
    await expect(result).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringMatching(/output time did not advance for 600 ms/) }),
    });
  });
});
