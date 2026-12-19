import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RecordingFilters, type FilterFailure } from "../src/components/recording-filters";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

function render(filtersFailed: FilterFailure[]) {
  return renderToStaticMarkup(React.createElement(RecordingFilters, {
    studioId: "std_studio", recordingId: "rec_episode", applyFilters: true, rawDeleted: true, filtersFailed,
  }));
}

it.each([
  [45_389, "45 s"],
  [1_834_267, "30 min 34 s"],
  [3_600_000, "1 h"],
])("formats the whole-frame notice duration for %d ms", (blurFallbackMs, duration) => {
  const html = render([{ name: "Sam", kind: "video", blurFallbackMs }]);
  expect(html).toContain('role="status"');
  expect(html).toContain(`Background blur was unavailable for ${duration} in Sam&#x27;s video. The whole picture was blurred during that time.`);
  expect(html).not.toContain("Filters couldn");
});

it("displays the missed and whole-frame blur notices separately", () => {
  const html = render([{ name: "Pat", kind: "audio" }, { name: "Sam", kind: "video", blurFallbackMs: 45_000 }]);
  expect(html).toContain("Filters couldn&#x27;t be applied to Pat&#x27;s audio, so it&#x27;s as recorded.");
  expect(html).toContain("Background blur was unavailable for 45 s in Sam&#x27;s video.");
});
