import { expect, it } from "vitest";
import { localUploadFinished } from "../src/app/session/[sessionId]/end-guidance";

it("keeps hosts on the page during delayed stop, blocked upload, and pending completion", () => {
  expect(localUploadFinished(true, { idle: true })).toBe(false);
  expect(localUploadFinished(false, { idle: false })).toBe(false);
  expect(localUploadFinished(false, null)).toBe(false);
  expect(localUploadFinished(false, { idle: true })).toBe(true);
});
