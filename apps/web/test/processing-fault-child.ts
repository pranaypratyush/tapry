import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { openDb, type Queryable } from "../src/server/db";
import { JobRunner } from "../src/server/jobs";
import type { Storage } from "../src/server/storage";

export type Fault = "none" | "upload" | "commit" | "rollback" | "socket-commit" | "socket-rollback" | "scratch-full" | "publication-full";

async function pause(fault: Fault, key?: string) {
  await new Promise<void>((resolve) => {
    process.once("message", () => resolve());
    process.send!({ fault, key });
  });
}

async function main() {
  const [url, root, fault] = process.argv.slice(2) as [string, string, Fault];
  const db = await openDb(url);
  let uploads = 0;
  // Persist real bytes across worker processes, including a partial object if killed mid-write.
  const storage = {
    async downloadTo(key, path, signal) {
      if (fault === "scratch-full") await symlink("/dev/full", path);
      await pipeline(createReadStream(join(root, key)), createWriteStream(path), { signal });
    },
    async uploadFrom(key, path, _contentType, signal) {
      const dest = join(root, key);
      await mkdir(dirname(dest), { recursive: true });
      const second = ++uploads === 2;
      const { size } = await stat(path);
      if (second && fault === "upload") {
        const midpoint = Math.floor(size / 2);
        await pipeline(createReadStream(path, { end: midpoint - 1 }), createWriteStream(dest), { signal });
        await pause(fault, key);
        await pipeline(createReadStream(path, { start: midpoint }), createWriteStream(dest, { flags: "a" }), { signal });
      } else {
        const target = second && fault === "publication-full" ? "/dev/full" : dest;
        await pipeline(createReadStream(path), createWriteStream(target), { signal });
      }
      return size;
    },
    async head(key) {
      try { return { bytes: (await stat(join(root, key))).size }; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    async delete(keys) {
      for (const key of keys) await rm(join(root, key), { force: true });
    },
  } satisfies Pick<Storage, "downloadTo" | "uploadFrom" | "head" | "delete">;

  if (fault === "socket-commit" || fault === "socket-rollback") {
    const transaction = db.transaction.bind(db);
    const query = pg.Client.prototype.query;
    let dropNextCommit = false;
    db.transaction = (fn) => transaction(async (tx) => {
      let publishing = false;
      const result = await fn({
        query: (sql, params) => {
          if (sql.includes("DELETE FROM outputs WHERE recording_id")) publishing = true;
          return tx.query(sql, params);
        },
      });
      dropNextCommit = publishing;
      return result;
    });
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      if (dropNextCommit && args[0] === "COMMIT") {
        dropNextCommit = false;
        const { stream } = (this as unknown as { connection: { stream: Duplex } }).connection;
        // Hold inbound replies before COMMIT is sent. Cork the socket for the
        // rollback variant so PostgreSQL never receives the pending COMMIT.
        stream.pause();
        if (fault === "socket-rollback") stream.cork();
        void pause(fault).then(() => stream.destroy(new Error("Test disconnected the PostgreSQL COMMIT socket")));
      }
      return Reflect.apply(query, this, args);
    } as typeof query;
  }

  if (fault === "commit" || fault === "rollback") {
    const transaction = db.transaction.bind(db);
    class RollBackPublication extends Error {}
    db.transaction = async <T,>(fn: (tx: Queryable) => Promise<T>): Promise<T> => {
      let publishing = false;
      try {
        const result = await transaction(async (tx) => {
          const value = await fn({
            query: (sql, params) => {
              if (sql.includes("DELETE FROM outputs WHERE recording_id")) publishing = true;
              return tx.query(sql, params);
            },
          });
          if (publishing && fault === "rollback") throw new RollBackPublication();
          return value;
        });
        if (!publishing) return result;
      } catch (err) {
        if (!(err instanceof RollBackPublication)) throw err;
      }
      // PostgreSQL has settled. The worker has not received the outcome.
      await pause(fault);
      throw new Error("Publication response lost");
    };
  }

  try {
    await new JobRunner(db, storage as Storage, {
      ffmpeg: process.env.TAPRY_TEST_FFMPEG ?? "ffmpeg",
      ffprobe: process.env.TAPRY_TEST_FFPROBE ?? "ffprobe",
      databaseUrl: url,
      maxAttempts: 1 + Number(fault !== "scratch-full" && fault !== "publication-full"),
    }).drain();
  } finally {
    await db.close();
    process.disconnect?.();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
  process.disconnect?.();
});
