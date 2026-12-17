import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const marker = ".tapry-owner";
const names = /^tapry-(?:job|whisper|asr|clips|notes)-.+$/;
export interface TemporaryOwner {
  jobId: string;
  attempts: number;
  instance: string;
  claimedAt: string;
}
const jobScope = new AsyncLocalStorage<TemporaryOwner>();

export function withTemporaryJob<T>(owner: TemporaryOwner, work: () => Promise<T>): Promise<T> {
  return jobScope.run(owner, work);
}

export async function makeTemporaryDirectory(prefix: "job" | "whisper" | "asr" | "clips" | "notes") {
  const dir = await mkdtemp(join(tmpdir(), `tapry-${prefix}-`));
  try {
    const owner = jobScope.getStore();
    if (owner) await writeFile(join(dir, marker), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    return dir;
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

/** Only known jobs without a live lock, and aged unmarked legacy folders, are candidates. */
export async function cleanupTemporaryDirectories(
  root: string,
  ageMs: number,
  instance: string,
  canRemove: (owner: TemporaryOwner) => Promise<boolean>,
) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !names.test(entry.name)) continue;
    const dir = join(root, entry.name);
    try {
      const stat = await lstat(dir);
      if (!stat.isDirectory() || Date.now() - stat.mtimeMs <= ageMs) continue;
      let file;
      try { file = await open(join(dir, marker), constants.O_RDONLY | constants.O_NOFOLLOW); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (Date.now() - stat.mtimeMs > 24 * 60 * 60_000) await rm(dir, { recursive: true, force: true });
          continue;
        }
        throw err;
      }
      let owner: TemporaryOwner;
      try { owner = JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
      if (typeof owner.jobId !== "string" || !owner.jobId || owner.instance !== instance ||
          !Number.isSafeInteger(owner.attempts) || typeof owner.claimedAt !== "string" || !owner.claimedAt) continue;
      if (await canRemove(owner)) await rm(dir, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[worker] temporary cleanup skipped:", entry.name, String(err));
    }
  }
}
