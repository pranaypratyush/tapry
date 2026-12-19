import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/server/db";
import { JobRunner } from "../src/server/jobs";
import { expectOk, FakeStorage, setup } from "./harness";

const serverUrl = process.env.TAPRY_DISPOSABLE_PG_URL;
const ffmpeg = process.env.TAPRY_TEST_FFMPEG ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";

describe.skipIf(!serverUrl)("clip claims on disposable PostgreSQL", () => {
  it.each(["expired", "superseded with a refunded attempt", "completed by a replacement"] as const)(
    "preserves earlier clips and publishes each waiting clip once when the original claim is %s",
    async (scenario) => {
      const database = `clip_claims_${randomUUID().replaceAll("-", "")}`;
      const admin = new pg.Client({ connectionString: serverUrl });
      const url = new URL(serverUrl!);
      url.pathname = `/${database}`;
      await admin.connect();
      try {
        await admin.query(`CREATE DATABASE "${database}"`);
        const storage = new FakeStorage();
        const t = await setup(storage, { dbUrl: url.href });
        try {
          const replacementDb = await openDb(url.href);
          try {
            const opts = { ffmpeg, ffprobe, lockMs: 600_000 };
            const first = new JobRunner(t.db, storage, opts);
            const second = new JobRunner(replacementDb, storage, opts);
            t.tick(5000);
            await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
            const combined = (await promisify(execFile)(ffmpeg, [
              "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-f", "wav", "pipe:1",
            ], { encoding: "buffer" })).stdout;
            const source = `outputs/${t.sessionId}/${t.recordingId}/combined.wav`;
            storage.put(source, combined, "audio/wav");
            await t.db.query("UPDATE recordings SET processing = 'ready', processed_at = now() WHERE id = $1", [t.recordingId]);
            await t.db.query(
              "INSERT INTO outputs (id, recording_id, kind, file_name, content_type, storage_key, bytes) VALUES ('out_combined', $1, 'combined', 'Combined.wav', 'audio/wav', $2, $3)",
              [t.recordingId, source, combined.length],
            );
            const path = `/studios/${t.studio.id}/recordings/${t.recordingId}/clips`;
            for (const [i, title] of ["Earlier clip", "Interrupted clip", "Last clip"].entries()) {
              await expectOk(t.hostBrowser.post(path, { startMs: i * 1000, endMs: (i + 1) * 1000, title }));
            }
            const clips = () => t.db.query<{ status: string; storage_key: string | null; bytes: number | null }>(
              `SELECT c.status, o.storage_key, o.bytes FROM clips c LEFT JOIN outputs o ON o.id = c.output_id
               WHERE c.recording_id = $1 ORDER BY c.start_ms`,
              [t.recordingId],
            );
            const job = async () => (await t.db.query<{ id: string; status: string; attempts: number; claimed_at: string }>(
              "SELECT id, status, attempts, run_after::text AS claimed_at FROM jobs WHERE recording_id = $1 AND type = 'clip_recording'",
              [t.recordingId],
            ))[0]!;
            const upload = storage.uploadFrom.bind(storage);
            const uploads = vi.spyOn(storage, "uploadFrom");
            const pauseUpload = () => {
              let reached!: (key: string) => void;
              let resume!: () => void;
              const arrived = new Promise<string>((resolve) => { reached = resolve; });
              const gate = new Promise<void>((resolve) => { resume = resolve; });
              uploads.mockImplementationOnce(async (...args) => {
                const bytes = await upload(...args);
                reached(args[0]);
                await gate;
                return bytes;
              });
              return {
                resume,
                arrived: (run: Promise<void>) => Promise.race([
                  arrived,
                  run.then(() => { throw new Error("Clip worker finished before reaching the upload gate"); }),
                ]),
              };
            };
            const refunded = scenario === "superseded with a refunded attempt";
            uploads.mockImplementationOnce(upload); // Publish the first clip before blocking the second.
            const stale = pauseUpload();
            const firstRun = first.drain();
            let replacementRun: Promise<void> | undefined;
            let replacementGate: ReturnType<typeof pauseUpload> | undefined;
            try {
              const staleKey = await stale.arrived(firstRun);
              const original = await job();
              expect(original).toMatchObject({ status: "running", attempts: 1 });
              const before = await clips();
              expect(before.map((clip) => clip.status)).toEqual(["ready", "queued", "queued"]);
              const earlierBytes = Buffer.from(storage.objects.get(before[0]!.storage_key!)!.data);
              expect(earlierBytes.length).toBeGreaterThan(0);
              expect(storage.objects.has(staleKey)).toBe(true);

              // Model a stalled worker's missed heartbeat without wall-clock sleeps.
              // A shutdown refund can make the next claim reuse the same attempt count.
              await t.db.query(
                "UPDATE jobs SET locked_until = now() - interval '1 second', attempts = attempts - $2 WHERE id = $1",
                [original.id, refunded ? 1 : 0],
              );
              first.stop(); // This worker can finish its current batch but cannot reclaim it.

              let replacementState;
              let replacementKey;
              let afterReplacement;
              if (refunded) {
                replacementGate = pauseUpload();
                replacementRun = second.drain();
                replacementKey = await replacementGate.arrived(replacementRun);
                replacementState = await job();
                expect(replacementState).toMatchObject({ id: original.id, status: "running", attempts: original.attempts });
                expect(replacementState.claimed_at).not.toBe(original.claimed_at);
              } else if (scenario === "completed by a replacement") {
                await second.drain();
                afterReplacement = await clips();
                expect(afterReplacement.map((clip) => clip.status)).toEqual(["ready", "ready", "ready"]);
                expect(await job()).toMatchObject({ id: original.id, status: "done" });
              }

              stale.resume();
              await firstRun;
              const afterStale = await clips();
              const afterStaleJob = await job();
              if (replacementGate) {
                replacementGate.resume();
                await replacementRun;
              } else if (!afterReplacement) {
                await second.drain();
              }

              expect(afterStale).toEqual(afterReplacement ?? before);
              if (replacementState) expect(afterStaleJob).toEqual(replacementState);
              const final = await clips();
              expect(final.map((clip) => clip.status)).toEqual(["ready", "ready", "ready"]);
              if (replacementKey) expect(final[1]!.storage_key).toBe(replacementKey);
              expect(final[0]).toEqual(before[0]);
              expect(storage.objects.get(final[0]!.storage_key!)!.data).toEqual(earlierBytes);
              const keys = final.map((clip) => clip.storage_key!).sort();
              expect(new Set(keys).size).toBe(3);
              expect(await t.db.query("SELECT storage_key FROM outputs WHERE kind = 'clip' ORDER BY storage_key"))
                .toEqual(keys.map((storage_key) => ({ storage_key })));
              for (const clip of final) expect(storage.objects.get(clip.storage_key!)?.bytes).toBe(clip.bytes);
              expect([...storage.objects.keys()].sort()).toEqual([source, ...keys].sort());
              expect(await job()).toMatchObject({ id: original.id, status: "done" });
            } finally {
              stale.resume();
              replacementGate?.resume();
              await Promise.allSettled([firstRun, replacementRun]);
            }
          } finally {
            await replacementDb.close();
          }
        } finally {
          await t.db.close();
        }
      } finally {
        try { await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`); }
        finally { await admin.end(); }
      }
    },
  );
});
