import { expect, it } from "vitest";
import { browserChecks } from "../src/lib/media/media";
import { translate } from "../src/lib/i18n";

it("reports the specific localized sound-format failure before joining", () => {
  const checks = browserChecks({ isSecureContext: true, hasMediaRecorder: true, hasIndexedDB: true,
    isTypeSupported: type => type === "video/webm", userAgent: "browser" });
  expect(checks.find(c => c.id === "recorder")).toMatchObject({ tone: "danger", msg: ["chk.noAudio"] });
  for (const locale of ["en", "ar", "de", "es", "fr", "pt"] as const) {
    const message = translate(locale, "chk.noAudio");
    expect(message.length).toBeGreaterThan(10);
    expect(message).not.toBe(translate(locale, "chk.noRecorder"));
  }
});
