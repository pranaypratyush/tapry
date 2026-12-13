import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { expect, it } from "vitest";

// Render the actual private EndedView from the room module, with its visual dependencies stubbed.
// This exercises the host's rendered instructions on both the old and new implementation.
function renderEnded(finishing: boolean, idle: boolean | null, pendingBytes = 0, guestDone = false) {
  const source = readFileSync(new URL("../src/app/session/[sessionId]/room.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function EndedView(");
  const end = source.indexOf("/** A device starts recording", start);
  if (start < 0 || end < 0) throw new Error("EndedView not found");
  const js = ts.transpileModule(source.slice(start, end) + "\nreturn EndedView;", {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const iconNames = new Proxy({}, { get: () => "icon" });
  const noop = () => null;
  const component = new Function("React", "useT", "mb", "cn", "Icon", "ICON", "Avatar", "Notice", "GuestAfterwards", js)(
    React, () => ({ t: (key: string) => key }), String,
    (...classes: unknown[]) => classes.filter(Boolean).join(" "), noop, iconNames, noop, noop, noop,
  );
  return renderToStaticMarkup(React.createElement(component, {
    ticket: { participantId: "host" }, isHost: true, selfName: "Host", studioId: "studio",
    participants: [{ id: "guest", displayName: "Guest" }],
    uploads: [{ participantId: "guest", tracks: 1, completeTracks: guestDone ? 1 : 0, bytes: 1 }],
    upload: idle === null ? null : { idle, pendingBytes, uploadedBytes: 0 }, finishing,
  }));
}

it.each([
  { label: "recorder stop", finishing: true, idle: true, pendingBytes: 0 },
  { label: "chunk upload", finishing: false, idle: false, pendingBytes: 1 },
  { label: "track completion", finishing: false, idle: false, pendingBytes: 0 },
  { label: "local queue initialization", finishing: false, idle: null, pendingBytes: 0 },
])("keeps the host on the page while $label is pending", ({ finishing, idle, pendingBytes }) => {
  const html = renderEnded(finishing, idle, pendingBytes);
  expect(html).not.toContain("Go to your studio");
  expect(html).not.toContain("You can close this page");
  expect(html).toContain("Keep this page open");
});

it("keeps the host's completion message pending even if the reported tracks are complete", () => {
  expect(renderEnded(false, false, 0, true)).not.toContain("Everything&#x27;s here.");
});

it("allows leaving once the host's local queue is idle", () => {
  expect(renderEnded(false, true)).toContain("Go to your studio");
  expect(renderEnded(false, true, 0, true)).toContain("Everything&#x27;s here.");
});
