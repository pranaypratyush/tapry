import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { expect, it } from "vitest";

it("keeps localized upload and recovery guidance when a guest has missing chunks and pending uploads", () => {
  const source = readFileSync(new URL("../src/app/session/[sessionId]/room.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function EndedView(");
  const end = source.indexOf("/** A device starts recording", start);
  if (start < 0 || end < 0) throw new Error("EndedView not found");
  const js = ts.transpileModule(source.slice(start, end) + "\nreturn EndedView;", { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  const noop = () => null;
  const notice = ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children);
  const component = new Function("React", "useT", "mb", "localUploadFinished", "cn", "Icon", "ICON", "Avatar", "Notice", "GuestAfterwards", js)(
    React, () => ({ t: (key: string) => key }), String,
    (active: boolean, upload: { idle: boolean } | null) => !active && upload?.idle === true,
    (...classes: unknown[]) => classes.filter(Boolean).join(" "), noop, new Proxy({}, { get: () => "icon" }), noop, notice, noop,
  );
  const html = renderToStaticMarkup(React.createElement(component, {
    ticket: { participantId: "guest" }, isHost: false, selfName: "Guest", studioId: "studio", participants: [],
    uploads: [{ participantId: "guest", tracks: 1, completeTracks: 0, missingTracks: 1, bytes: 1 }],
    upload: { idle: false, pendingBytes: 1, uploadedBytes: 0 }, finishing: false,
  }));
  expect(html).toContain("end.sending");
  expect(html).toContain("end.reopen");
  expect(html).toContain("end.missingChunks");
});
