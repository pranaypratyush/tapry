import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CancelledError, FfmpegError, run, withCancel } from "../src/ffmpeg.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function fixture(mode: "success" | "failure" | "cancel") {
  const dir = await mkdtemp(join(tmpdir(), "tapry-multi-output-"));
  directories.push(dir);
  const paths = [join(dir, "one.mp4"), join(dir, "two.mp4")];
  const ready = join(dir, "ready.json");
  const script = join(dir, "fake-ffmpeg.cjs");
  await writeFile(script, `const fs = require('node:fs');\nconst paths = ${JSON.stringify(paths)};\nfor (const path of paths) fs.writeFileSync(path, 'partial');\nfs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify(process.argv.slice(2)));\n${mode === "cancel" ? "setInterval(() => {}, 1000);" : `process.exit(${mode === "failure" ? 1 : 0});`}\n`);
  const args = [script, "-i", "input.webm", "-map", "0:v", paths[0]!, "-map", "0:a", paths[1]!];
  return { args, paths, ready };
}

async function waitForReady(path: string): Promise<string[]> {
  let argv: string[] = [];
  await vi.waitFor(async () => { argv = JSON.parse(await readFile(path, "utf8")) as string[]; }, { timeout: 5000, interval: 20 });
  return argv;
}

describe("watched FFmpeg output arguments", () => {
  it.each([
    ["-i", "input.webm", "-c:v", "libx264", "out.mp4"],
    ["-i", "one.mp4", "-i", "two.mp4", "-filter_complex", "[0:v][1:v]overlay[v]", "-map", "[v]", "out.mp4"],
  ])("keeps the existing single output argument order", async (...args) => {
    const script = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
    const actual = JSON.parse(await run(process.execPath, ["-e", script, "--", ...args], { watchProgress: true })) as string[];
    expect(actual).toEqual([...args.slice(0, -1), "-nostats", "-progress", "pipe:2", args.at(-1)]);
  });

  it("places progress before the first output and retains successful outputs", async () => {
    const { args, paths, ready } = await fixture("success");
    await run(process.execPath, args, { watchProgress: true, outputPaths: paths });
    const argv = await waitForReady(ready);
    expect(argv).toEqual(["-i", "input.webm", "-map", "0:v", "-nostats", "-progress", "pipe:2", paths[0], "-map", "0:a", paths[1]]);
    expect(await Promise.all(paths.map((path) => readFile(path, "utf8")))).toEqual(["partial", "partial"]);
  });

  it.each(["failure", "cancel"] as const)("removes every declared output on %s", async (mode) => {
    const { args, paths, ready } = await fixture(mode);
    const controller = new AbortController();
    const result = withCancel(controller.signal, () => run(process.execPath, args, { watchProgress: true, outputPaths: paths }));
    const settled = result.then(() => null, (err: unknown) => err);
    await waitForReady(ready);
    if (mode === "cancel") controller.abort();
    const error = await settled;
    if (mode === "cancel") expect(error).toBeInstanceOf(CancelledError);
    else expect(error).toBeInstanceOf(Error);
    for (const path of paths) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("keeps the original synchronous spawn error for undeclared outputs", async () => {
  await expect(run("invalid\0binary", [])).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
});

it("rejects undeclared pre-aborts without waiting for output cleanup", async () => {
  const controller = new AbortController();
  controller.abort();
  let received: unknown;
  const settled = withCancel(controller.signal, () => run(process.execPath, [])).catch((err: unknown) => { received = err; });
  await Promise.resolve();
  expect(received).toBeInstanceOf(CancelledError);
  expect(received).not.toHaveProperty("cleanupErrors");
  await settled;
});


it("keeps declared files until a child that emitted an error actually closes", async () => {
  const { args, paths, ready } = await fixture("cancel");
  const pending = run(process.execPath, args, { outputPaths: paths }).catch((err: unknown) => err);
  const child = vi.mocked(spawn).mock.results.at(-1)!.value as ReturnType<typeof spawn>;
  try {
    await waitForReady(ready);
    child.emit("error", new Error("signal refused"));
    expect.soft(vi.mocked(rm).mock.calls.some(([path]) => paths.includes(String(path)))).toBe(false);
    expect(await readFile(paths[0]!, "utf8")).toBe("partial");
  } finally {
    child.kill("SIGKILL");
    await pending;
  }
  expect(await pending).toBeInstanceOf(FfmpegError);
  expect(await pending).toMatchObject({ message: expect.stringContaining("signal refused") });
  for (const path of paths) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("attaches output cleanup failures without changing cancellation identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tapry-cancel-cleanup-"));
  directories.push(dir);
  const controller = new AbortController();
  controller.abort();
  // rm(force) still rejects a directory without recursive mode.
  const result = withCancel(controller.signal, () => run(process.execPath, [dir], { outputPaths: [dir] }));
  const err: unknown = await result.catch((reason: unknown) => reason);
  expect(err).toBeInstanceOf(CancelledError);
  expect(err).toMatchObject({ cleanupErrors: [expect.objectContaining({ code: "ERR_FS_EISDIR" })] });
});
