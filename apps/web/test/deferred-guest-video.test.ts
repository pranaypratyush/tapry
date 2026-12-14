import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chunkStorageKey } from "@tapry/shared";
import type { User } from "../src/server/auth";
import { expectOk, FakeStorage, setup, sha256 } from "./harness";

describe("deferred guest video", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let storage: FakeStorage;

  beforeEach(async () => {
    storage = new FakeStorage();
    t = await setup(storage);
  });
  afterEach(() => t?.db.close());

  async function published() {
    const mimeType = "video/webm;codecs=vp8";
    const { trackId } = (await expectOk(t.call(`/sessions/${t.sessionId}/tracks`, {
      recordingId: t.recordingId, kind: "video", mimeType, startedAt: t.now(),
    }))).body;
    const media = "original video";
    const rawKey = chunkStorageKey(t.sessionId, trackId, 0);
    const meta = { bytes: media.length, sha256: sha256(media) };
    const chunk = `/sessions/${t.sessionId}/tracks/${trackId}/chunks/0`;
    await expectOk(t.call(`${chunk}/upload-url`, { ...meta, mimeType }));
    storage.put(rawKey, media, mimeType);
    await expectOk(t.call(`${chunk}/commit`, { ...meta, startTs: t.now(), endTs: t.now() + 1000 }));
    t.tick(1000);
    await expectOk(t.call(`/sessions/${t.sessionId}/tracks/${trackId}/complete`, { stoppedAt: t.now(), lastSeq: 0 }));
    await expectOk(t.client({ token: t.host.token }).post(`/sessions/${t.sessionId}/recordings/${t.recordingId}/stop`));

    // Seed an already published full revision. The retention tests use its persisted files.
    await t.db.query("DELETE FROM jobs WHERE recording_id = $1", [t.recordingId]);
    await t.db.query(`UPDATE recordings SET processing = 'ready', revision = 1, published_media_version = media_version,
                        processed_at = clock_timestamp(), processing_started_at = clock_timestamp() WHERE id = $1`, [t.recordingId]);
    for (const kind of ["video", "combined"]) {
      const key = `outputs/${t.sessionId}/${t.recordingId}/${kind}.mp4`;
      const data = `published ${kind}`;
      storage.put(key, data, "video/mp4");
      await t.db.query(
        `INSERT INTO outputs (id, recording_id, track_id, participant_id, kind, file_name, content_type, storage_key, bytes)
         VALUES ($1, $2, $3, $4, $1, $1 || '.mp4', 'video/mp4', $5, $6)`,
        [kind, t.recordingId, kind === "video" ? trackId : null, kind === "video" ? t.guest.participantId : null, key, data.length],
      );
    }
    return rawKey;
  }

  const owner = async (): Promise<User> => (await expectOk(t.hostBrowser.get("/auth/me"))).body.user;
  const enqueue = (host: User, revision = 1) =>
    t.services.processing.enqueueDeferredGuestVideo(host, t.studio.id, t.recordingId, revision, t.guest.participantId);
  const work = () => t.db.query(
    "SELECT expected_revision, guest_id, recipe, state FROM deferred_guest_video_work WHERE recording_id = $1",
    [t.recordingId],
  );

  it("persists at most one work record per recording, revision and guest", async () => {
    const insert = (revision: number) => t.db.query(
      `INSERT INTO deferred_guest_video_work (recording_id, expected_revision, guest_id, recipe)
       VALUES ($1, $2, $3, $4) RETURNING expected_revision, state`,
      [t.recordingId, revision, t.guest.participantId, { selection: { version: 1, mode: "full" } }],
    );

    expect(await insert(1)).toEqual([{ expected_revision: 1, state: "queued" }]);
    await expect(insert(1)).rejects.toMatchObject({ code: "23505" });
    expect(await insert(2)).toEqual([{ expected_revision: 2, state: "queued" }]);
  });

  it("deduplicates concurrent enqueue calls and defaults absent selection to full", async () => {
    await published();
    const host = await owner();
    const first = await Promise.all([enqueue(host), enqueue(host)]);
    const expected = {
      expected_revision: 1,
      guest_id: t.guest.participantId,
      recipe: { selection: { version: 1, mode: "full" }, videoQuality: "1080p", frameRate: "30", levelLoudness: true, applyFilters: true },
      state: "queued",
    };
    expect(first).toEqual([expected, expected]);
    expect(await work()).toEqual([expected]);
  });

  it("returns the saved recipe when the same work is requested after settings change", async () => {
    await published();
    const host = await owner();
    await t.db.query("UPDATE studios SET settings = $2 WHERE id = $1", [
      t.studio.id,
      { exportSelection: { version: 1, mode: "combined-first" }, videoQuality: "720p", frameRate: "24", levelLoudness: false },
    ]);
    const first = await enqueue(host);
    expect(first.recipe).toEqual({
      selection: { version: 1, mode: "combined-first" }, videoQuality: "720p", frameRate: "24", levelLoudness: false, applyFilters: true,
    });

    await expectOk(t.hostBrowser.patch(`/studios/${t.studio.id}`, { settings: { videoQuality: "1080p", frameRate: "30" } }));
    expect(await enqueue(host)).toEqual(first);
    expect(await work()).toEqual([first]);
  });
});
