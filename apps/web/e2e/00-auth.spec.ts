import type { Page } from "@playwright/test";
import { expect, HOST_EMAIL, PASSWORD, test } from "./fixtures";

test.skip(({ browserName }) => browserName !== "chromium", "covers the host authentication UI in Chromium");

async function fillCredentials(page: Page) {
  // The password toggle confirms hydration before submitting on a cold dev server.
  const show = page.getByRole("button", { name: "Show what you typed" });
  const hide = page.getByRole("button", { name: "Hide what you typed" });
  await expect(async () => {
    await show.click();
    await expect(hide).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await hide.click();
  await page.getByLabel("Email", { exact: true }).fill(HOST_EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
}

test("a host creates the admin account on a fresh server and logs in through the UI", async ({ page }) => {
  // This file runs before specs that seed the admin in the default single-worker run.
  await page.goto("/");
  const signup = page.getByRole("link", { name: "Create admin account" });
  const login = page.getByRole("link", { name: "Log in" });
  await expect(signup.or(login)).toBeVisible();
  if (await signup.isVisible()) {
    await test.step("Create the first admin through signup", async () => {
      await signup.click();
      await fillCredentials(page);
      await page.getByLabel("Your name").fill("Dev Host");
      await page.getByLabel("Setup code").fill("e2e-setup-code-12345");
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page).toHaveURL(/\/studios\/(?:new|std_[\w-]+)$/);
    });
    await page.context().clearCookies();
    await page.goto("/");
  }
  await test.step("Sign back in through the login form", async () => {
    await login.click();
    await fillCredentials(page);
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    await expect(page).toHaveURL(/\/studios\/(?:new|std_[\w-]+)$/);
  });
});
