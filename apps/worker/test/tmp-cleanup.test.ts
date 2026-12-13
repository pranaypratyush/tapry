import { lstat, mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import * as worker from "../src/index.js";

let root: string;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

it("cleans an expired job from a previous container while preserving locked and foreign jobs", async () => {
  root = await mkdtemp(join(tmpdir(), "tapry-test-"));
  const stale = join(root, "tapry-job-stale");
  const live = join(root, "tapry-whisper-live");
  const foreign = join(root, "tapry-clips-foreign");
  const legacy = join(root, "tapry-notes-legacy");
  const recent = join(root, "tapry-job-recent");
  const unrelated = join(root, "other");
  for (const dir of [stale, live, foreign, legacy, recent, unrelated]) await mkdir(dir);
  const owner = (jobId: string) => JSON.stringify({ jobId });
  await writeFile(join(stale, ".tapry-owner"), owner("previous-container"));
  await writeFile(join(live, ".tapry-owner"), owner("locked"));
  await writeFile(join(foreign, ".tapry-owner"), owner("foreign"));
  const old = new Date(Date.now() - 60_000);
  for (const dir of [stale, live, foreign, legacy, unrelated]) await utimes(dir, old, old);
  await symlink(stale, join(root, "tapry-notes-link"));
  const cleanup = (worker as unknown as { cleanupTemporaryDirectories?: (root: string, ageMs: number, canRemove: (jobId: string) => Promise<boolean>) => Promise<void> }).cleanupTemporaryDirectories;
  expect(cleanup).toBeTypeOf("function");
  await cleanup!(root, 30_000, async (id) => id === "previous-container");
  await expect(lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(live, ".tapry-owner"), "utf8")).resolves.toBe(owner("locked"));
  await expect(readFile(join(foreign, ".tapry-owner"), "utf8")).resolves.toBe(owner("foreign"));
  expect((await lstat(recent)).isDirectory()).toBe(true);
  expect((await lstat(join(root, "tapry-notes-link"))).isSymbolicLink()).toBe(true);
  expect((await lstat(unrelated)).isDirectory()).toBe(true);
});
