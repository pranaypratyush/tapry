import { expect, it } from "vitest";
import { combinedOverlays } from "../src/combined-visibility.js";

it("orders repeated speakers by first appearance and each screen immediately below its own PiP", () => {
  const overlays = combinedOverlays(
    [
      { id: "a", start: 0, end: 10 },
      { id: "b", start: 10, end: 20 },
      { id: "a", start: 20, end: 30 },
    ],
    [
      { kind: "video", participantId: "b", path: "b-camera" },
      { kind: "screen", participantId: "a", path: "a-screen", intervals: [[12.0004, 28.0004], [30, 32]] },
      { kind: "video", participantId: "a", path: "a-camera" },
      { kind: "screen", participantId: "c", path: "c-screen", intervals: [[28, 30]] },
      { kind: "screen", participantId: "b", path: "inactive-screen", intervals: [] },
    ],
    { w: 352, h: 198, margin: 28 },
  );

  const full = { x: 0, y: 0, w: 1920, h: 1080 };
  expect(overlays.map(({ layer, source, active, rect }) => [layer, source.participantId, source.path, active, rect])).toEqual([
    ["speaker", "a", "a-camera", [[0, 10], [20, 30]], full],
    ["speaker", "b", "b-camera", [[10, 20]], full],
    ["screen", "a", "a-screen", [[12, 28], [30, 32]], full],
    ["pip", "a", "a-camera", [[12, 28], [30, 32]], { x: 1540, y: 854, w: 352, h: 198 }],
    ["screen", "c", "c-screen", [[28, 30]], full],
  ]);
});
