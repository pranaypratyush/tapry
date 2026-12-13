import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const marker = ".tapry-owner";
const names = /^tapry-(?:job|whisper|clips|notes)-.+$/;
const jobScope = new AsyncLocalStorage<string>();

export function withTemporaryJob<T>(id: string, work: () => Promise<T>): Promise<T> {
  return jobScope.run(id, work);
}

export async function makeTemporaryDirectory(prefix: "job" | "whisper" | "clips" | "notes") {
  const dir = await mkdtemp(join(tmpdir(), `tapry-${prefix}-`));
  try {
    const jobId = jobScope.getStore();
    if (jobId) await writeFile(join(dir, marker), JSON.stringify({ jobId }), { flag: "wx", mode: 0o600 });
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
  canRemove: (jobId: string) => Promise<boolean>,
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
          await rm(dir, { recursive: true, force: true });
          continue;
        }
        throw err;
      }
      let owner: { jobId?: unknown };
      try { owner = JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
      if (typeof owner.jobId !== "string" || !owner.jobId) continue;
      if (await canRemove(owner.jobId)) await rm(dir, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[worker] temporary cleanup skipped:", entry.name, String(err));
    }
  }
}
