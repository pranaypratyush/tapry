// What goes wrong on real people's computers: a second tab, joining again as someone new, and a
// recorder that stops by itself. Each should end with nothing lost.
import { randomBytes } from "node:crypto";
import { createStudio, expect, otherPerson, signInHost, test } from "./fixtures";
import { PREFLIGHT_TIMESLICE_MS } from "../src/lib/media/recording-preflight";
import type { Browser, BrowserContext, Page } from "@playwright/test";

test.skip(({ browserName }) => browserName !== "chromium" && !process.env.E2E_ALL, "the same in every engine (E2E_ALL=1 runs it everywhere)");

async function hostAndGuest(host: Page, browser: Browser) {
  await signInHost(host);
  const { studioUrl, inviteUrl } = await createStudio(host, `Recovery ${randomBytes(2).toString("hex")}`);
  await host.getByRole("button", { name: "Enter studio" }).click();
  await host.getByRole("button", { name: "Enter the studio" }).click({ timeout: 20_000 });
  // A cold dev server compiles session and call routes while the host connects.
  await expect(host.getByText("Connected", { exact: true })).toBeVisible({ timeout: 45_000 });
  const context: BrowserContext = await otherPerson(browser);
  const guest = await context.newPage();
  await guest.addInitScript(trackRecorders, PREFLIGHT_TIMESLICE_MS);
  await joinAs(guest, inviteUrl, "Sam Guest");
  return { context, guest, studioUrl, inviteUrl };
}

/** Track the session recorders while leaving preflight samples out of the restart count. */
function trackRecorders(preflightTimeslice: number) {
  const MR = window.MediaRecorder;
  const w = window as unknown as { __recorders: MediaRecorder[] };
  w.__recorders = [];
  window.MediaRecorder = class extends MR {
    start(timeslice?: number) {
      super.start(timeslice);
      if (timeslice !== undefined && timeslice !== preflightTimeslice) w.__recorders.push(this);
    }
  } as typeof MediaRecorder;
}

async function joinAs(page: Page, inviteUrl: string, name: string) {
  await test.step(`Set up the studio connection for ${name}`, async () => {
    await page.goto(inviteUrl, { timeout: 45_000 });
    await page.getByLabel("Your name").fill(name);
    await page.getByRole("checkbox").check();
    const [joined] = await Promise.all([
      page.waitForResponse(response =>
        response.request().method() === "POST" && new URL(response.url()).pathname === "/api/join",
      { timeout: 45_000 }),
      page.getByRole("button", { name: /^(Continue|Join as someone new)$/ }).click(),
    ]);
    expect(joined.ok(), `Guest join setup for ${name} returned HTTP ${joined.status()}`).toBe(true);
    await expect(page, `Studio navigation did not finish for ${name}`).toHaveURL(/\/session\//, { timeout: 45_000 });
    const enter = page.getByRole("button", { name: "Join the studio" });
    await expect(enter, `Green-room checks did not enable Join for ${name}`).toBeEnabled({ timeout: 45_000 });
    await enter.click();
    await expect(page.getByText("Waiting for the host to start recording.")).toBeVisible();
  }, { timeout: 90_000 });
}

test("a second tab waits instead of recording the same person twice", async ({ page: host, browser }) => {
  const { context, guest } = await hostAndGuest(host, browser);
  const second = await context.newPage();
  await second.goto(guest.url());
  await expect(second.getByTestId("open-elsewhere")).toBeVisible();
  await expect(second.getByRole("button", { name: "Join the studio" })).toHaveCount(0);
  // Closing the first lets the second carry on by itself.
  await guest.close();
  await expect(second.getByRole("button", { name: "Join the studio" })).toBeVisible({ timeout: 20_000 });
  await context.close();
});

test("joining again as someone new doesn't strand what was recorded before", async ({ page: host, browser }) => {
  const { context, guest, inviteUrl } = await hostAndGuest(host, browser);
  await test.step("Start recording and register the guest's camera and microphone tracks", async () => {
    const registered = (kind: "audio" | "video") => guest.waitForResponse(response => {
      const request = response.request();
      return request.method() === "POST" && response.ok() &&
        /^\/api\/sessions\/[^/]+\/tracks$/.test(new URL(response.url()).pathname) &&
        request.postDataJSON()?.kind === kind;
    }, { timeout: 45_000 });
    const [started] = await Promise.all([
      host.waitForResponse(response =>
        response.request().method() === "POST" && /^\/api\/sessions\/[^/]+\/recordings$/.test(new URL(response.url()).pathname),
      { timeout: 45_000 }),
      registered("audio"),
      registered("video"),
      host.getByRole("button", { name: "Record", exact: true }).click(),
    ]);
    expect(started.ok(), `Recording setup returned HTTP ${started.status()}`).toBe(true);
  }, { timeout: 60_000 });
  await expect(host.getByTestId("participant-upload").nth(1)).toContainText("Recording", { timeout: 15_000 });
  await context.setOffline(true);
  await guest.waitForTimeout(6_000); // chunks pile up on the device
  await guest.close({ runBeforeUnload: false });
  await host.getByRole("button", { name: "Stop recording" }).click();
  await context.setOffline(false);

  const back = await context.newPage();
  await joinAs(back, inviteUrl, "Sam Again");
  // The new person's ticket replaced the old one, but the old tracks still arrive.
  await expect(host.getByTestId("participant-upload").nth(1)).toContainText("✓ Uploaded", { timeout: 60_000 });
  await context.close();
});

test("a recorder that stops by itself carries on in a new track", async ({ page: host, browser }) => {
  // Allow cold setup, upload and rendering within the overall limit. The restart check stays at 15 s.
  test.setTimeout(300_000);
  const { context, guest, studioUrl } = await hostAndGuest(host, browser);
  await host.getByRole("button", { name: "Record", exact: true }).click();
  await expect.poll(() => guest.evaluate(() => (window as unknown as { __recorders: MediaRecorder[] }).__recorders.length), { timeout: 15_000 }).toBe(2);
  await guest.waitForTimeout(5_000);
  await guest.evaluate(() => (window as unknown as { __recorders: MediaRecorder[] }).__recorders
    .find(recorder => recorder.state === "recording" && recorder.stream.getVideoTracks().length)!.stop());
  // A new recorder takes over, and the alert clears once it has.
  await expect.poll(() => guest.evaluate(() => (window as unknown as { __recorders: MediaRecorder[] }).__recorders.length), { timeout: 15_000 }).toBe(3);
  await expect(guest.getByText("Recording problem:")).toHaveCount(0);
  await guest.waitForTimeout(5_000);
  await host.getByRole("button", { name: "Stop recording" }).click();
  await expect(host.getByTestId("participant-upload")).toHaveText([/✓ Uploaded/, /✓ Uploaded/], { timeout: 60_000 });
  await host.goto(studioUrl);
  await expect(host.getByTestId("recording-status").first()).toHaveText(/Ready/, { timeout: 120_000 });
  await context.close();
});
