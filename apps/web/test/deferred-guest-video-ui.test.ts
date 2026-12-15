import React, { type FormEvent } from "react";
import { studioSettings } from "@tapry/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GuestVideoRows } from "../src/components/deferred-guest-videos";
import { ExportModeField, StudioSettingsForm } from "../src/components/studio-forms";
import type { DeferredGuestVideoSummary } from "../src/server/processing";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

it("hides the export setting when disabled and disables combined-first for immediate purge", () => {
  const render = (policy: { immediate: boolean; rawRetentionDays: number | null } | null) =>
    renderToStaticMarkup(React.createElement(ExportModeField, { policy, selection: { version: 1, mode: "combined-first" } }));
  expect(render(null)).toBe("");
  const immediate = render({ immediate: true, rawRetentionDays: 0 });
  expect(immediate).toMatch(/<option[^>]*value="combined-first"[^>]*disabled|<option[^>]*disabled[^>]*value="combined-first"/);
  expect(immediate).toContain("removed immediately");
  const enabled = render({ immediate: false, rawRetentionDays: 7 });
  expect(enabled).toContain("7 days");
  expect(enabled).toMatch(/value="combined-first" selected=""/);
});

const guests: DeferredGuestVideoSummary[] = [
  { guestId: "available", name: "Ava", state: "available" },
  { guestId: "queued", name: "Ben", state: "queued" },
  { guestId: "running", name: "Cai", state: "running" },
  { guestId: "ready", name: "Dee", state: "ready", outputId: "out_dee" },
  { guestId: "failed", name: "Eli", state: "failed" },
  { guestId: "stale", name: "Flo", state: "stale" },
];

function guestRows(rawDeleted: boolean, sourceCurrent: boolean, rawRetentionDays: number | null = null) {
  return renderToStaticMarkup(React.createElement(GuestVideoRows, {
    studioId: "std_studio", recordingId: "rec_episode", guests, rawDeleted, sourceCurrent,
    policy: { immediate: false, rawRetentionDays },
    processedAt: Date.UTC(2026, 11, 14, 12),
    onRequest() {},
    onManage() {},
  }));
}

it("shows individual deferred states and offers only the relevant action", () => {
  const html = guestRows(false, true);
  expect(html).toContain("while the original uploads are kept");
  expect(html).toContain("Make video");
  expect(html).toContain("Queued");
  expect(html).toContain("Making video");
  expect(html).toContain("Cancel video for Ben");
  expect(html).toContain("Cancel video for Cai");
  expect(html).toContain("Delete video for Dee");
  expect(html).toContain("Ready");
  expect(html).toContain("Failed");
  expect(html).toContain("Retry");
  expect(html).toContain("Superseded");
  expect(html).toContain("/api/studios/std_studio/recordings/rec_episode/outputs/out_dee");
});

it("keeps ready downloads visible and refuses actions for removed or superseded sources", () => {
  const expired = guestRows(true, true);
  expect(expired).toContain("original uploads were removed");
  expect(expired).not.toMatch(/>Make video<|>Retry</);
  expect(expired).toContain("outputs/out_dee");
  expect(expired).toContain("Delete video for Dee");
  const newer = guestRows(false, false);
  expect(newer).toContain("newer uploads");
  expect(newer).not.toMatch(/>Make video<|>Retry</);
});

it("shows when originals become eligible for removal using the configured days", () => {
  const html = guestRows(false, true, 3);
  expect(html).toMatch(/Original uploads can be removed from Dec 17, 2026.*12:00 PM UTC/);
});

it.each([
  { name: "flag-off save", exportPolicy: null, section: "recording", selection: undefined },
  { name: "guest settings save", exportPolicy: { immediate: false, rawRetentionDays: 7 }, section: "guests", selection: undefined },
  { name: "enabled recording save", exportPolicy: { immediate: false, rawRetentionDays: 7 }, section: "recording",
    selection: { version: 1, mode: "combined-first" } },
] as const)("sends the appropriate export field on $name", async ({ exportPolicy, section, selection }) => {
  const fields = new FormData();
  fields.set("name", "Studio");
  fields.set("frameRate", "25");
  if (selection) fields.set("exportMode", "combined-first");
  vi.stubGlobal("FormData", vi.fn(function () { return fields; }));
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  let submit!: (event: FormEvent<HTMLFormElement>) => Promise<void>;
  function CaptureForm() {
    const form = StudioSettingsForm({ studioId: "std_studio", name: "Studio", hostName: "Host",
      settings: studioSettings.parse({ exportSelection: { version: 1, mode: "combined-first" } }), exportPolicy, section });
    submit = form.props.onSubmit;
    return form;
  }
  renderToStaticMarkup(React.createElement(CaptureForm));
  vi.useFakeTimers();
  try {
    await submit({ currentTarget: {}, preventDefault() {} } as FormEvent<HTMLFormElement>);
  } finally {
    vi.useRealTimers();
  }

  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, request] = fetch.mock.calls[0]!;
  expect(url).toBe("/api/studios/std_studio");
  expect(request.method).toBe("PATCH");
  const body = JSON.parse(String(request.body));
  expect(body.settings.frameRate).toBe("25");
  if (selection) expect(body.settings.exportSelection).toEqual(selection);
  else expect(body.settings).not.toHaveProperty("exportSelection");
});
