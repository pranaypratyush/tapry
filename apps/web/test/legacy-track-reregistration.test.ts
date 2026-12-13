import { expect, it } from "vitest";
import { FakeStorage, setup } from "./harness";

it("allows the original owner to retry an existing legacy Ogg track without allowing new Ogg tracks", async () => {
  const t = await setup(new FakeStorage());
  const path = `/sessions/${t.sessionId}/tracks`;
  const body = { recordingId: t.recordingId, kind: "audio", startedAt: t.now(), mimeType: "audio/webm;codecs=opus" };
  const original = await t.call(path, body); expect(original.status).toBe(201);
  const trackId = original.body.trackId;
  const legacy = { ...body, trackId, mimeType: "audio/ogg;codecs=opus" };
  await t.db.query("UPDATE tracks SET mime_type = $2 WHERE id = $1", [trackId, legacy.mimeType]);
  expect((await t.call(path, legacy)).status).toBe(201);
  expect((await t.call(path, { ...legacy, trackId: undefined })).status).toBe(400);
  expect((await t.call(path, legacy, t.host.token)).status).toBe(400);
  expect((await t.call(path, { ...legacy, mimeType: "audio/ogg;codecs=other" })).status).toBe(400);
});
