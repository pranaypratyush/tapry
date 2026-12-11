import { createStudio, expect, go, signInHost, test } from "./fixtures";

test("shows the published encoder on recording details", async ({ page }) => {
  await signInHost(page);
  const { studioUrl } = await createStudio(page, "Encoder details");
  const studioId = /\/studios\/([\w-]+)/.exec(studioUrl)![1]!;
  await page.getByRole("button", { name: "Enter studio" }).click();
  await page.getByRole("button", { name: "Enter the studio" }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Record", exact: true }).click();
  await page.waitForTimeout(7_000);
  await page.getByRole("button", { name: "Stop recording" }).click();
  await expect(page.getByTestId("participant-upload")).toHaveText([/✓ Uploaded/], { timeout: 120_000 });
  await page.goto(studioUrl);
  await expect(page.getByTestId("recording-status").first()).toHaveText(/Ready/, { timeout: 240_000 });
  const recordingId: string = await page.evaluate(async (id) => (await (await fetch(`/api/studios/${id}/recordings`)).json()).recordings[0].id, studioId);
  await go(page, `/recordings/${recordingId}`);
  await expect(page.getByTestId("published-encoders")).toHaveText("Video: H.264 (x264)");
  await page.screenshot({ path: "test-results/published-encoders.png", fullPage: true });
});
