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
  const youngLegacy = join(root, "tapry-notes-young");
  const unrelated = join(root, "other");
  for (const dir of [stale, live, foreign, legacy, recent, youngLegacy, unrelated]) await mkdir(dir);
  const owner = (jobId: string) => JSON.stringify({ jobId, attempts: 1, instance: "instance-a", claimedAt: "2026-01-01T00:00:00Z" });
  await writeFile(join(stale, ".tapry-owner"), owner("previous-container"));
  await writeFile(join(live, ".tapry-owner"), owner("locked"));
  const foreignOwner = JSON.stringify({ jobId: "foreign", attempts: 1, instance: "another-instance", claimedAt: "2026-01-01T00:00:00Z" });
  await writeFile(join(foreign, ".tapry-owner"), foreignOwner);
  const old = new Date(Date.now() - 25 * 60 * 60_000);
  for (const dir of [stale, live, foreign, legacy, unrelated]) await utimes(dir, old, old);
  const young = new Date(Date.now() - 23 * 60 * 60_000);
  await utimes(youngLegacy, young, young);
  await symlink(live, join(root, "tapry-notes-link"));
  const cleanup = (worker as unknown as { cleanupTemporaryDirectories?: (root: string, ageMs: number, instance: string, canRemove: (owner: { jobId: string }) => Promise<boolean>) => Promise<void> }).cleanupTemporaryDirectories;
  expect(cleanup).toBeTypeOf("function");
  await cleanup!(root, 30_000, "instance-a", async (owner) => owner.jobId === "previous-container");
  await expect(lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(live, ".tapry-owner"), "utf8")).resolves.toBe(owner("locked"));
  await expect(readFile(join(foreign, ".tapry-owner"), "utf8")).resolves.toBe(foreignOwner);
  expect((await lstat(recent)).isDirectory()).toBe(true);
  expect((await lstat(youngLegacy)).isDirectory()).toBe(true);
  expect((await lstat(join(root, "tapry-notes-link"))).isSymbolicLink()).toBe(true);
  expect((await lstat(unrelated)).isDirectory()).toBe(true);
});


it("writes a claim and instance marker for temporary media", async () => {
  const scope = { jobId: "job_1", attempts: 2, instance: "instance-a", claimedAt: "2026-01-01T00:00:00Z" };
  const api = worker as unknown as { withTemporaryJob: <T>(owner: typeof scope, fn: () => Promise<T>) => Promise<T>; makeTemporaryDirectory: (prefix: "job") => Promise<string> };
  const dir = await api.withTemporaryJob(scope, () => api.makeTemporaryDirectory("job"));
  try { expect(JSON.parse(await readFile(join(dir, ".tapry-owner"), "utf8"))).toEqual(scope); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

it("propagates cancellation through nested work before starting more I/O", async () => {
  const abort = new AbortController();
  const api = worker as unknown as { withCancel: <T>(signal: AbortSignal, fn: () => Promise<T>) => Promise<T>; throwIfCancelled: () => void };
  await api.withCancel(abort.signal, async () => {
    expect(api.throwIfCancelled).toBeTypeOf("function");
    api.throwIfCancelled();
    abort.abort();
    expect(() => api.throwIfCancelled()).toThrow("Stopped before it finished");
  });
});
