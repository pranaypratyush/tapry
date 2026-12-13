import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FfmpegError } from "../src/ffmpeg.js";
import { runVideo, VideoEncodeError } from "../src/video-encoder.js";

describe.skipIf(process.platform === "win32")("FFmpeg encode progress", () => {
  let dir: string;
  let bin: string;
  const stallMs = 600;
  const deadlineMs = 3_000;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tapry-ffmpeg-progress-"));
    bin = join(dir, "fake-ffmpeg");
    // Keep reporting frames even when output time stops advancing.
    await writeFile(bin, `#!${process.execPath}
const { writeSync } = require("node:fs");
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

  it("classifies a stalled NVENC encode as a hardware failure", async () => {
    const result = runVideo(bin, ["stuck"], "h264_nvenc", deadlineMs);
    await expect(result).rejects.toBeInstanceOf(VideoEncodeError);
    await expect(result).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringMatching(/output time did not advance for 600 ms/) }),
    });
  });
});
