import { expect, test } from "@playwright/test";
import { DEFAULT_REPOS, mockApi, repoCard } from "./fixtures";
import type { RepoFixture } from "./fixtures";

test.describe("dashboard with mocked API", () => {
  test("renders repository cards with Private/Public badges", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const website = repoCard(page, "acme/website");
    const handbook = repoCard(page, "acme/handbook");
    const assets = repoCard(page, "other-org/assets");

    await expect(page.locator(".repo-card")).toHaveCount(3);
    await expect(website.locator(".private-badge")).toHaveText("Private");
    await expect(handbook.locator(".public-badge")).toHaveText("Public");
    await expect(assets.locator(".private-badge")).toHaveText("Private");
    await expect(website.locator(".repo-name")).toHaveText("acme/website");
    await expect(page.locator(".account-login")).toHaveText("octocat");
  });

  test("overview separates proposed from merged savings and shows images optimized", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const strip = page.locator(".overview-strip");
    const proposed = strip.locator(".overview-cell").nth(2);
    const merged = strip.locator(".overview-cell").nth(3);
    const images = strip.locator(".overview-cell").nth(4);

    // 提出来的降幅永远不写成 "saved"。
    await expect(proposed.locator(".overview-label")).toHaveText(
      "Size reduction proposed",
    );
    await expect(proposed.locator(".overview-value")).toHaveText("2.5 MB");
    await expect(proposed.locator(".overview-note")).toHaveText(
      "in pull requests, merged or not",
    );
    await expect(proposed).not.toHaveClass(/overview-highlight/);

    // 合并口径并排高亮，两个口径的差别一眼可辨。
    await expect(merged.locator(".overview-label")).toHaveText(
      "Merged savings",
    );
    await expect(merged.locator(".overview-value")).toHaveText("1.8 MB");
    await expect(merged.locator(".overview-note")).toHaveText(
      "4 of 9 pull requests accepted",
    );
    await expect(merged).toHaveClass(/overview-highlight/);

    await expect(images.locator(".overview-label")).toHaveText(
      "Images optimized",
    );
    await expect(images.locator(".overview-value")).toHaveText("270");
  });

  test("repo cards surface last-run results, merged savings and failures", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const website = repoCard(page, "acme/website");
    await expect(website.locator(".last-run-detail")).toHaveText(
      "Last run: 18 images · 312 KB",
    );
    await expect(
      website.locator(".repo-metric", { hasText: "Merged savings" }),
    ).toContainText("1.8 MB");
    await expect(
      website.locator(".repo-metric", { hasText: "Merged savings" }),
    ).toContainText("3 of 8 PRs accepted · 37.5%");
    await expect(website.locator(".last-run-error")).toHaveCount(0);

    // 没有合并记录的卡片不显示接受率行，也不编造数字。
    await expect(
      repoCard(page, "acme/handbook").locator(".metric-sub"),
    ).toHaveCount(0);
  });

  test("a failed last run shows the error detail on the card", async ({
    page,
  }) => {
    const repos = DEFAULT_REPOS.map((repo) => ({ ...repo }));
    const website = repos.find((repo) => repo.fullName === "acme/website");
    if (website) {
      website.lastRunState = "failed";
      website.lastRunError = "decode_failed: 2 images could not be read";
      website.lastRunImages = null;
      website.lastRunSavedBytes = 0;
    }
    await mockApi(page, { repos });
    await page.goto("/");

    const card = repoCard(page, "acme/website");
    await expect(card.locator(".last-run-error")).toHaveText(
      "decode_failed: 2 images could not be read",
    );
    await expect(card.locator(".last-run-detail")).toHaveCount(0);
  });

  test("toggle POSTs the settings change and shows the notice", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const card = repoCard(page, "acme/handbook");
    const toggle = card.locator(".toggle-control");
    await expect(card.locator(".toggle-label")).toHaveText("Off");

    const posted = page.waitForRequest(
      (request) =>
        request.url().endsWith("/api/repos/acme/handbook/settings") &&
        request.method() === "POST",
    );
    await toggle.click();
    const request = await posted;

    expect(request.postDataJSON()).toEqual({ enabled: true });
    await expect(card.locator(".repo-notice")).toHaveText(
      "Optimization enabled for acme/handbook.",
    );
    await expect(card.locator(".toggle-input")).toBeChecked();
    await expect(card.locator(".toggle-label")).toHaveText("On");
  });

  test("Request new optimization POSTs and reports the queued run", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const card = repoCard(page, "acme/website");
    const posted = page.waitForRequest(
      (request) =>
        request.url().endsWith("/api/repos/acme/website/optimize") &&
        request.method() === "POST",
    );
    await card
      .getByRole("button", { name: "Request new optimization" })
      .click();
    await posted;

    await expect(card.locator(".repo-notice")).toContainText(
      "Optimization queued.",
    );
    await expect(card.locator(".repo-notice")).toContainText(
      "We’ll update this repository when it’s ready.",
    );
  });

  test("coalesced optimize reports the already-in-progress copy", async ({
    page,
  }) => {
    await mockApi(page, { optimize: "coalesced" });
    await page.goto("/");

    const card = repoCard(page, "other-org/assets");
    await card
      .getByRole("button", { name: "Request new optimization" })
      .click();

    await expect(card.locator(".repo-notice")).toContainText(
      "An optimization is already in progress for this repository.",
    );
    await expect(card.locator(".repo-notice")).toContainText(
      "Your request was grouped with it.",
    );
  });

  test("settings dialog saves the default branch override via POST", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const card = repoCard(page, "acme/website");
    await card.getByRole("button", { name: "Settings" }).click();

    const dialog = page.locator("dialog.settings-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".settings-label")).toHaveText(
      "Default branch override:",
    );

    const input = dialog.locator("#settings-branch");
    await input.fill("release");

    const posted = page.waitForRequest(
      (request) =>
        request.url().endsWith("/api/repos/acme/website/settings") &&
        request.method() === "POST",
    );
    await dialog.getByRole("button", { name: "Save changes" }).click();
    const request = await posted;

    expect(request.postDataJSON()).toEqual({
      defaultBranchOverride: "release",
    });
    await expect(dialog).toHaveCount(0);
    await expect(card.locator(".repo-notice")).toContainText(
      "Default branch override saved as “release”.",
    );
  });

  test("View run history expands and shows totals plus the run table", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const card = repoCard(page, "acme/website");
    const detail = card.locator("button.button-detail:not(.settings-button)");
    await expect(detail).toHaveText(/View run history/);
    await expect(detail).toHaveAttribute("aria-expanded", "false");
    await detail.click();

    const panel = card.locator(".stats-panel");
    await expect(panel).toBeVisible();
    await expect(detail).toHaveAttribute("aria-expanded", "true");
    await expect(detail).toHaveText(/Hide run history/);

    await expect(panel.getByText("Optimization history")).toBeVisible();
    await expect(panel.locator(".stats-total")).toHaveCount(5);
    await expect(panel.locator(".stats-total").nth(0)).toContainText("Before");
    await expect(panel.locator(".stats-total").nth(3)).toContainText("Merged");
    await expect(panel.locator(".stats-total").nth(3)).toContainText(
      "1,800 KB",
    );
    await expect(panel.locator(".stats-total").nth(3)).toContainText(
      "3 PRs · 37.5% accepted",
    );
    await expect(panel.locator(".stats-total").nth(4)).toContainText("12");
    await expect(panel.locator(".stats-total").nth(4)).toContainText(
      "264 images optimized",
    );
    // 节省量口径是"提出来的降幅"（不区分是否合并），文案用 Proposed
    await expect(panel.getByText("Proposed")).toBeVisible();

    const reasons = panel.locator(".reasons-section");
    await expect(reasons.getByText("Why images were skipped")).toBeVisible();
    await expect(reasons.getByText("Last 30 days")).toBeVisible();
    // 按次数降序：not_smaller 96 → ignored 40 → too_large 7 → pr_limit 2。
    // container_channel 是执行路径不是跳过，绝不能出现在这个块里。
    await expect(reasons.locator(".reason-item")).toHaveCount(4);
    await expect(reasons.locator(".reason-item").nth(0)).toContainText(
      "96 images",
    );
    await expect(reasons.locator(".reason-item").nth(0)).toContainText(
      "Already optimized",
    );
    await expect(reasons.locator(".reason-item").nth(1)).toContainText(
      "40 runs",
    );
    await expect(reasons.locator(".reason-item").nth(2)).toContainText(
      "7 images",
    );
    await expect(reasons.locator(".reason-item").nth(3)).toContainText(
      "2 runs",
    );
    await expect(reasons.locator(".reason-item").nth(3)).toContainText(
      "Deferred to next run",
    );
    await expect(reasons.getByText("Used previous result")).toHaveCount(0);
    await expect(reasons.getByText(/container_channel/i)).toHaveCount(0);

    const headers = panel.locator(".history-table thead th");
    await expect(headers).toHaveText([
      "State",
      "Trigger",
      "Images",
      "Saved",
      "Created",
      "PR",
    ]);

    const firstRow = panel.locator(".history-table tbody tr").first();
    await expect(firstRow).toContainText("Done");
    await expect(firstRow).toContainText("schedule");
    await expect(firstRow).toContainText("18");
    await expect(firstRow.locator(".run-duration")).toHaveText("4.2s");

    // 失败/被门限拦下的 run 把 error 摘要放在 State 下面，完整内容进 title。
    const secondRow = panel.locator(".history-table tbody tr").nth(1);
    await expect(secondRow.locator(".run-error")).toHaveText(
      "outside_schedule: daily",
    );
    await expect(secondRow.locator(".run-error")).toHaveAttribute(
      "title",
      "outside_schedule: daily",
    );
    await expect(secondRow.locator(".run-duration")).toHaveText("1.8s");

    await expect(panel.locator(".pulls-section")).toBeVisible();
    await expect(
      panel.locator('a[href="https://github.com/acme/website/pull/12"]'),
    ).toHaveCount(2);
    // D11：每个 PR 行标明所属分片分支。
    await expect(panel.locator(".pull-branch")).toHaveText([
      "imgbot",
      "imgbot-2",
    ]);
    // D23：merged 与 open/closed 一样是可展示的终态。
    await expect(panel.locator(".pull-state")).toHaveText(["Open", "Merged"]);
    await expect(panel.locator(".pull-dates").nth(1)).toContainText("Merged ");
  });

  test("stats without any skip reasons shows a quiet empty state", async ({
    page,
  }) => {
    await mockApi(page);
    await page.goto("/");

    const card = repoCard(page, "acme/handbook");
    await card.locator("button.button-detail:not(.settings-button)").click();
    const panel = card.locator(".stats-panel");
    await expect(panel).toBeVisible();

    const reasons = panel.locator(".reasons-section");
    await expect(reasons.getByText("Why images were skipped")).toBeVisible();
    await expect(reasons.getByText("Last 30 days")).toBeVisible();
    await expect(reasons.locator(".reason-item")).toHaveCount(0);
    await expect(reasons.locator(".reasons-empty")).toHaveText(
      "Nothing was skipped in this window.",
    );
  });

  test("older backend payloads without the new fields still render", async ({
    page,
  }) => {
    const NEW_FIELDS = [
      "lastRunImages",
      "lastRunSavedBytes",
      "lastRunError",
      "mergedSavedBytes",
      "mergedPulls",
      "closedPulls",
      "pullAcceptancePct",
      "imagesOptimized",
    ] as const;
    const legacyRepos = DEFAULT_REPOS.map((repo) => {
      const clone: Record<string, unknown> = { ...repo };
      for (const key of NEW_FIELDS) delete clone[key];
      return clone as RepoFixture;
    });
    await mockApi(page, { repos: legacyRepos });
    await page.goto("/");

    // 缺字段按 0/null 处理：页面不炸，合并不凭空捏造。
    await expect(page.locator(".repo-card")).toHaveCount(3);
    const merged = page.locator(".overview-strip .overview-cell").nth(3);
    await expect(merged.locator(".overview-value")).toHaveText("0 B");
    await expect(merged.locator(".overview-note")).toHaveText(
      "no accepted pull requests yet",
    );
    await expect(
      repoCard(page, "acme/website").locator(".last-run-detail"),
    ).toHaveCount(0);
  });
});

test.describe("手动触发的 60s 冷却（§13.7）", () => {
  test("请求成功后按钮置灰到冷却结束", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");

    const card = repoCard(page, "acme/website");
    await card
      .getByRole("button", { name: "Request new optimization" })
      .click();

    await expect(card.locator(".repo-notice")).toContainText(
      "Optimization queued.",
    );
    const cooling = card.getByRole("button", {
      name: "Just requested — try again in a minute",
    });
    await expect(cooling).toBeVisible();
    await expect(cooling).toBeDisabled();
  });

  test("429 cooldown → 提示剩余秒数并置灰", async ({ page }) => {
    await mockApi(page, { optimize: "cooldown" });
    await page.goto("/");

    const card = repoCard(page, "acme/website");
    await card
      .getByRole("button", { name: "Request new optimization" })
      .click();

    await expect(card.locator(".repo-notice")).toContainText(
      "Try again in 42s",
    );
    await expect(
      card.getByRole("button", {
        name: "Just requested — try again in a minute",
      }),
    ).toBeDisabled();
  });
});
