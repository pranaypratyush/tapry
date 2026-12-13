import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FfmpegError, run } from "../src/ffmpeg.js";

it.skipIf(process.platform === "win32")("kills a forking wrapper and its child on excessive output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tapry-probe-group-"));
  const started = join(dir, "started");
  const escaped = join(dir, "escaped");
  // The grandchild owns the output pipe. It exits on its own after recording a failure
  // witness, so testing the old implementation cannot leave a running process behind.
  const grandchild = `
    const { writeFileSync } = require("node:fs");
    writeFileSync(process.argv[1], process.ppid + " " + process.pid);
    process.stdout.write("oversize");
    setTimeout(() => writeFileSync(process.argv[2], "still running"), 1000);
  `;
  const wrapper = `
    require("node:child_process").spawn(process.execPath, process.argv.slice(1), { stdio: "inherit" });
  `;
  try {
    const result = run(process.execPath, ["-e", wrapper, "--", "-e", grandchild, started, escaped], { maxOutputBytes: 4 });
    await expect(result).rejects.toThrow(/output limit/i);
    await expect(result).rejects.toBeInstanceOf(FfmpegError);
    const pids = await readFile(started, "utf8");
    expect(pids).toMatch(/^\d+ \d+$/);
    console.info("Synthetic wrapper and child PIDs:", pids);
    expect(existsSync(escaped)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
