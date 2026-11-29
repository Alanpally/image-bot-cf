// The minimal "real Worker + real D1" chain promised by DESIGN §13.7-1:
// OAuth session → repo toggle → manual trigger, against the actual Worker
// (wrangler dev, local D1) instead of the mocked /api responses.
//
// GitHub is the only thing faked (e2e/real/mock-github.mjs). The session row is
// seeded in D1 by prepare.mjs, so the browser only ever carries the
// `ib_session` cookie — the same shape a real OAuth login produces.
import { expect, test, type Page } from "@playwright/test";

const SESSION_ID = "e2e-session";

test.beforeEach(async ({ context }) => {
  await context.addCookies([
    {
      name: "ib_session",
      value: SESSION_ID,
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      // The Worker sets Secure; local http://127.0.0.1 is a trustworthy origin,
      // but the cookie is injected directly so keep the flag off for safety.
      secure: false,
      sameSite: "Lax",
    },
  ]);
});

function repoCard(page: Page, fullName: string) {
  return page.locator(".repo-card", { hasText: fullName });
}

test.describe("real Worker + real D1", () => {
  test("session and repo list come from the Worker and its D1", async ({
    page,
  }) => {
    await page.goto("/");

    // /api/me → seeded sessions row (not a mocked response).
    await expect(page.locator(".account-login")).toHaveText("e2e-user");
    await expect(page.locator(".repo-card")).toHaveCount(2);

    // repos.enabled seeded as 1 for both → "On" without any client default.
    const site = repoCard(page, "acme/site");
    await expect(site.locator(".toggle-label")).toHaveText("On");
    await expect(site.locator(".toggle-input")).toBeChecked();
  });

  test("toggling a repo writes D1 and survives a full reload", async ({
    page,
  }) => {
    await page.goto("/");
    const card = repoCard(page, "acme/site");
    await expect(card.locator(".toggle-label")).toHaveText("On");

    const posted = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/repos/acme/site/settings") &&
        response.request().method() === "POST",
    );
    await card.locator(".toggle-control").click();
    const response = await posted;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({
      fullName: "acme/site",
      enabled: false,
    });

    await expect(card.locator(".toggle-label")).toHaveText("Off");
    await expect(card.locator(".repo-notice")).toHaveText(
      "Optimization paused for acme/site.",
    );

    // Reload: a fresh GET /api/repos must read the updated D1 row.
    await page.reload();
    const after = repoCard(page, "acme/site");
    await expect(after.locator(".toggle-label")).toHaveText("Off");
    await expect(after.locator(".toggle-input")).not.toBeChecked();
  });

  test("manual trigger reaches the real Worker (202 + queued notice)", async ({
    page,
  }) => {
    await page.goto("/");
    const card = repoCard(page, "acme/trigger");

    const posted = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/repos/acme/trigger/optimize") &&
        response.request().method() === "POST",
    );
    await card
      .getByRole("button", { name: "Request new optimization" })
      .click();
    const response = await posted;

    expect(response.status()).toBe(202);
    const body = await response.json();
    expect(body).toMatchObject({ started: true });
    expect(typeof body.runId).toBe("string");

    await expect(card.locator(".repo-notice")).toContainText(
      "Optimization queued.",
    );
  });
});
