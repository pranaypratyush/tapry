import { expect, it } from "vitest";
import { createTrackBody } from "@tapry/shared";
import { FakeStorage, setup } from "./harness";

it("rejects unsupported containers with an explicit 400 and accepts worker containers", async () => {
  const base = { recordingId: "r", kind: "audio", startedAt: 0 };
  for (const mimeType of ["audio/webm;codecs=opus", "audio/mp4; codecs=mp4a.40.2", "video/webm", "video/mp4", "video/x-matroska", "Audio/WebM"]) {
    expect(createTrackBody.safeParse({ ...base, mimeType }).success).toBe(true);
  }
  for (const mimeType of ["audio/ogg;codecs=opus", "audio/wav", "video/quicktime", "application/octet-stream"]) {
    expect(createTrackBody.safeParse({ ...base, mimeType }).success).toBe(false);
  }
  const t = await setup(new FakeStorage());
  for (const mimeType of ["video/webm;codecs=vp8", "video/mp4;codecs=avc1.42E01E"]) {
    const mask = await t.call(`/sessions/${t.sessionId}/tracks`, { ...base, recordingId: t.recordingId, startedAt: t.now(), kind: "mask", mimeType });
    expect(mask.status).toBe(201);
  }
  const result = await t.call(`/sessions/${t.sessionId}/tracks`, { ...base, recordingId: t.recordingId, startedAt: t.now(), mimeType: "audio/ogg;codecs=opus" });
  expect(result.status).toBe(400);
  expect(result.body).toMatchObject({ error: "invalid_body", issues: expect.arrayContaining([expect.objectContaining({ path: ["mimeType"], message: expect.stringContaining("WebM") })]) });
});
