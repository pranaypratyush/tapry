import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { expect, it } from "vitest";

// Render the actual private EndedView from the room module, with its visual dependencies stubbed.
// This exercises the host's rendered instructions on both the old and new implementation.
function renderEnded(finishing: boolean, idle: boolean) {
  const source = readFileSync(new URL("../src/app/session/[sessionId]/room.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function EndedView(");
  const end = source.indexOf("/** A device starts recording", start);
  if (start < 0 || end < 0) throw new Error("EndedView not found");
  const js = ts.transpileModule(source.slice(start, end) + "\nreturn EndedView;", {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const iconNames = new Proxy({}, { get: () => "icon" });
  const noop = () => null;
  const component = new Function("React", "useT", "mb", "localUploadFinished", "cn", "Icon", "ICON", "Avatar", "Notice", "GuestAfterwards", js)(
    React, () => ({ t: (key: string) => key }), String,
    (active: boolean, upload: { idle: boolean } | null) => !active && upload?.idle === true,
    (...classes: unknown[]) => classes.filter(Boolean).join(" "), noop, iconNames, noop, noop, noop,
  );
  return renderToStaticMarkup(React.createElement(component, {
    ticket: { participantId: "host" }, isHost: true, selfName: "Host", studioId: "studio",
    participants: [{ id: "guest", displayName: "Guest" }],
    uploads: [{ participantId: "guest", tracks: 1, completeTracks: 0, bytes: 1 }],
    upload: { idle, pendingBytes: 1, uploadedBytes: 0 }, finishing,
  }));
}

it("keeps the host on the page while stop, upload or track completion is pending", () => {
  for (const [finishing, idle] of [[true, true], [false, false]] as const) {
    const html = renderEnded(finishing, idle);
    expect(html).toContain("Keep this page open");
    expect(html).not.toContain("Go to your studio");
    expect(html).not.toContain("You can close this page");
  }
  expect(renderEnded(false, true)).toContain("Go to your studio");
});
