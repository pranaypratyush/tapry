import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { withCancel } from "../src/ffmpeg.js";
import { transcribeAudio } from "../src/transcribe.js";

it.each([
  { phase: "conversion", durationMs: 30_000, deadlineMs: 150_000 },
  { phase: "HTTP conversion", durationMs: 30_000, deadlineMs: 150_000 },
  { phase: "inference", durationMs: 30_000, deadlineMs: 540_000 },
  { phase: "inference", durationMs: 60_000, deadlineMs: 780_000 },
  { phase: "inference", durationMs: null, deadlineMs: 57_900_000 },
])("kills a stuck $phase child at the deadline for $durationMs ms of audio", async ({ phase, durationMs, deadlineMs }) => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-deadline-"));
  const marker = join(dir, "pid");
  const stuck = join(dir, "stuck");
  const converter = join(dir, "convert");
  const recognizer = join(dir, "recognize");
  const input = join(dir, "audio.wav");
  const script = (body: string) => `#!${process.execPath}\nconst fs = require("node:fs");\n${body}\n`;
  const abort = new AbortController();
  let pid: number | undefined;
  let outcome: Promise<unknown> | undefined;
  try {
    await Promise.all([
      writeFile(input, ""),
      writeFile(stuck, script(`fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid), { flag: "wx" }); setInterval(() => {}, 1000);`), { mode: 0o700 }),
      writeFile(converter, script("fs.copyFileSync(process.argv[process.argv.indexOf('-i') + 1], process.argv.at(-1));"), { mode: 0o700 }),
      writeFile(recognizer, script("fs.writeFileSync(process.argv[process.argv.indexOf('-of') + 1] + '.json', '{\"result\":{\"language\":\"en\"}}');"), { mode: 0o700 }),
    ]);
    // The same pipeline succeeds when both children respond.
    await expect(transcribeAudio(input, { ffmpeg: converter, whisper: recognizer, model: "test" }))
      .resolves.toEqual({ language: "en", segments: [] });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opts = phase === "HTTP conversion"
      ? { backend: "http" as const, url: "http://127.0.0.1:1/transcribe", ffmpeg: stuck, durationMs }
      : { ffmpeg: phase === "conversion" ? stuck : converter, whisper: phase === "inference" ? stuck : recognizer, model: "test", durationMs };
    const work = withCancel(abort.signal, () => transcribeAudio(input, opts));
    outcome = work.catch((error: unknown) => error);
    for (let i = 0; i < 100 && !pid; i++) {
      const value = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      pid = Number(value);
      if (!pid) await sleep(20);
    }
    expect(pid).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(() => process.kill(pid!, 0)).not.toThrow();
    await vi.advanceTimersByTimeAsync(1);
    await expect(Promise.race([outcome, sleep(1000, new Error("child remained running past its deadline"), { ref: false })]))
      .resolves.toMatchObject({ message: expect.stringContaining(`timed out after ${deadlineMs} ms`) });
    expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/);
  } finally {
    vi.useRealTimers();
    abort.abort();
    await outcome;
    await rm(dir, { recursive: true, force: true });
  }
});
