import type { OutputFile } from "./pipeline.js";
import type { Shot } from "./speaker.js";

type RenderedSource = Pick<OutputFile, "kind" | "participantId" | "path" | "intervals">;
type Rectangle = Readonly<{ x: number; y: number; w: number; h: number }>;
/** Seconds at the precision sent to FFmpeg. Both endpoints are enabled. */
type ClosedInterval = readonly [start: number, end: number];

export interface CombinedOverlay {
  layer: "speaker" | "screen" | "pip";
  slot: number;
  source: Pick<RenderedSource, "participantId" | "path">;
  active: readonly ClosedInterval[];
  rect: Rectangle;
}

const fullFrame = { x: 0, y: 0, w: 1920, h: 1080 };
const seconds = (value: number) => Math.round(value * 1000) / 1000;
const closedInterval = (start: number, end: number): ClosedInterval => [seconds(start), seconds(end)];

/**
 * Timed overlays above the grid, back to front. At a shared endpoint, both layers are
 * enabled and the later overlay covers the earlier one. Speakers are layered by first
 * shot appearance, so a returning speaker may be underneath the outgoing speaker at the cut.
 * Shares follow rendered output order, with each camera PiP directly above its own share.
 * A later share covers both an earlier share and its PiP, including at a shared endpoint.
 */
export function combinedOverlays(
  shots: readonly Shot[],
  sources: readonly RenderedSource[],
  pip: { w: number; h: number; margin: number },
): CombinedOverlay[] {
  const cameraFor = (id: string | undefined) => sources.find((source) => source.kind === "video" && source.participantId === id);
  const bySpeaker = new Map<string, ClosedInterval[]>();
  for (const { id, start, end } of shots) {
    const interval = closedInterval(start, end);
    const active = bySpeaker.get(id);
    if (active) active.push(interval);
    else bySpeaker.set(id, [interval]);
  }

  const overlays: CombinedOverlay[] = [];
  for (const [id, active] of bySpeaker) {
    const source = cameraFor(id);
    if (source) overlays.push({ layer: "speaker", slot: overlays.length, source, active, rect: fullFrame });
  }
  const corner = { x: fullFrame.w - pip.w - pip.margin, y: fullFrame.h - pip.h - pip.margin, w: pip.w, h: pip.h };
  let slot = 0;
  for (const source of sources) {
    if (source.kind !== "screen" || !source.intervals?.length) continue;
    const active = source.intervals.map(([start, end]) => closedInterval(start, end));
    overlays.push({ layer: "screen", slot, source, active, rect: fullFrame });
    const camera = cameraFor(source.participantId);
    if (camera) overlays.push({ layer: "pip", slot, source: camera, active, rect: corner });
    slot++;
  }
  return overlays;
}
