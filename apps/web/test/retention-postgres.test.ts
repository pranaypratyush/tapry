import { chunkStorageKey } from "@tapry/shared";
import { expect, it, vi } from "vitest";
import pg from "pg";
import { openDb } from "../src/server/db";
import { JobRunner } from "../src/server/jobs";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

// Set only to a fresh disposable PostgreSQL database for this integration test.
const url = process.env.TAPRY_DISPOSABLE_PG_URL;
it.skipIf(!url)("keeps a late completion when purge runs before its enqueue", async () => {
  const storage = new FakeStorage();
  const t = await setup(storage, { dbUrl: url });
  const other = await openDb(url);
  try {
    const create = async (text: string, finish: boolean) => {
      const { trackId } = (await expectOk(t.call(`/sessions/${t.sessionId}/tracks`, { recordingId: t.recordingId, kind: "audio", mimeType: "audio/webm;codecs=opus", startedAt: t.now() }))).body;
      const meta = { bytes: text.length, sha256: sha256(text) };
      await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/0/upload-url`, { ...meta, mimeType: "audio/webm;codecs=opus" }));
      storage.put(chunkStorageKey(t.sessionId, trackId, 0), text);
      await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/0/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1 }));
      if (finish) await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 }));
      return trackId as string;
    };
    const first = await create("first", true);
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));
    await t.db.query("DELETE FROM jobs WHERE recording_id = $1", [t.recordingId]);
    const key = `outputs/${t.sessionId}/${t.recordingId}/first.wav`;
    storage.put(key, "processed audio");
    await t.db.query("INSERT INTO outputs (id, recording_id, track_id, kind, file_name, content_type, storage_key, bytes) VALUES ('out_a', $1, $3, 'audio', 'first.wav', 'audio/wav', $2, 15)", [t.recordingId, key, first]);
    await t.db.query("UPDATE recordings SET processing = 'ready', processing_started_at = now() + interval '1 second' WHERE id = $1", [t.recordingId]);
    await t.db.query("INSERT INTO jobs (id, type, recording_id) VALUES ('job_raw', 'purge_raw', $1)", [t.recordingId]);
    const late = await create("late", false);
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(t.services.processing, "maybeEnqueue").mockImplementationOnce(async () => { reached(); await gate; });
    const complete = t.call(`/sessions/${t.sessionId}/tracks/${late}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
    await arrived;
    try {
      await new JobRunner(other, storage, { ffmpeg: "ffmpeg", ffprobe: "ffprobe", rawRetentionMs: 0 }).drain();
      const [row] = await other.query<{ raw_deleted_at: Date | null }>("SELECT raw_deleted_at FROM recordings WHERE id = $1", [t.recordingId]);
      expect(row!.raw_deleted_at).toBeNull();
      expect(storage.objects.has(chunkStorageKey(t.sessionId, late, 0))).toBe(true);
    } finally {
      release();
      await complete;
    }

    // Hold the same row lock used by purge. Observe the completion blocked on it
    // before committing the marker, without relying on wall-clock delays.
    const arriving = await create("another", false);
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM recordings WHERE id = $1 FOR UPDATE", [t.recordingId]);
      const pending = t.call(`/sessions/${t.sessionId}/tracks/${arriving}/complete`, { stoppedAt: t.now(), lastSeq: 0 });
      for (;;) {
        const [state] = await other.query<{ status: string; blocked: boolean }>(
          `SELECT t.status, EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.wait_event_type = 'Lock'
            AND a.query LIKE '%SELECT deleted_at, raw_deleted_at FROM recordings%FOR SHARE%') AS blocked
           FROM tracks t WHERE t.id = $1`, [arriving]);
        if (state!.blocked || state!.status !== "recording") break;
      }
      await holder.query("UPDATE recordings SET raw_deleted_at = now() WHERE id = $1", [t.recordingId]);
      await holder.query("COMMIT");
      expect((await pending).status).toBe(410);
      const [track] = await other.query<{ status: string }>("SELECT status FROM tracks WHERE id = $1", [arriving]);
      expect(track!.status).toBe("recording");
    } finally {
      await holder.end();
    }
  } finally {
    await other.close();
    await t.db.close();
  }
});
