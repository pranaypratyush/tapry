import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setup } from "./harness";

describe("deferred guest video", () => {
  let t: Awaited<ReturnType<typeof setup>>;

  beforeEach(async () => {
    t = await setup();
  });
  afterEach(() => t?.db.close());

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
});
