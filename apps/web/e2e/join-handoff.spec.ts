import { randomBytes } from "node:crypto";
import { createStudio, expect, signInHost, test } from "./fixtures";

test("a device change during a delayed join never transfers the stopped preview", async ({ page }) => {
  await page.addInitScript(() => {
    const media = navigator.mediaDevices;
    const get = media.getUserMedia.bind(media);
    const state = window as unknown as { preview?: MediaStream; opening?: boolean; releaseMedia?: () => void };
    let calls = 0;
    media.getUserMedia = async (constraints) => {
      if (++calls > 1) {
        state.opening = true;
        await new Promise<void>((resolve) => { state.releaseMedia = resolve; });
      }
      const stream = await get(constraints);
      state.preview ??= stream;
      return stream;
    };
  });
  await signInHost(page);
  await createStudio(page, `Handoff ${randomBytes(2).toString("hex")}`);
  await page.getByRole("button", { name: "Enter studio" }).click();
  const join = page.getByRole("button", { name: "Enter the studio" });
  await expect(join).toBeEnabled({ timeout: 30_000 });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let requested!: () => void;
  const requestSeen = new Promise<void>((resolve) => { requested = resolve; });
  await page.route("**/producer", async (route) => { requested(); await blocked; await route.continue(); });
  await join.click();
  await requestSeen;
  await page.getByRole("combobox", { name: "Camera", exact: true }).selectOption("off");
  await expect.poll(() => page.evaluate(() => {
    const state = window as unknown as { preview?: MediaStream; opening?: boolean };
    return state.opening && state.preview?.getTracks().every((track) => track.readyState === "ended");
  })).toBe(true);
  const producerResponse = page.waitForResponse((response) => response.url().endsWith("/producer") && response.request().method() === "PUT");
  release();
  await producerResponse;
  await page.evaluate(() => (window as unknown as { releaseMedia?: () => void }).releaseMedia?.());
  await expect(join).toBeEnabled({ timeout: 30_000 });
});

test("an independently ended preview joins and reacquires a live device", async ({ page }) => {
  await page.addInitScript(() => {
    const media = navigator.mediaDevices;
    const get = media.getUserMedia.bind(media);
    const state = window as unknown as { captures: MediaStream[] };
    state.captures = [];
    media.getUserMedia = async (constraints) => {
      const stream = await get(constraints);
      state.captures.push(stream);
      return stream;
    };
  });
  await signInHost(page);
  await createStudio(page, `Ended device ${randomBytes(2).toString("hex")}`);
  await page.getByRole("button", { name: "Enter studio" }).click();
  const join = page.getByRole("button", { name: "Enter the studio" });
  await expect(join).toBeEnabled({ timeout: 60_000 });
  const previous = await page.evaluate(() => {
    const state = window as unknown as { captures: MediaStream[] };
    const stream = state.captures.at(-1)!;
    stream.getAudioTracks()[0]!.stop();
    return state.captures.length;
  });
  await join.click();
  await expect(join).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => page.evaluate((n) => {
    const state = window as unknown as { captures: MediaStream[] };
    return state.captures.slice(n).some((s) => s.getAudioTracks().some((t) => t.readyState === "live"));
  }, previous), { timeout: 30_000 }).toBe(true);
});
