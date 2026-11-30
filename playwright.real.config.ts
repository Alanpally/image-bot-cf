// Real-backend e2e: the Worker itself (wrangler dev, local D1), no API mocks.
//
// Run with `npm run e2e:real`. The mocked suite in playwright.config.ts stays
// untouched; this lane is deliberately separate so a failure here never hides
// a frontend-only regression (and vice versa).
import { defineConfig, devices } from "@playwright/test";

const PORT = 8788;
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "e2e/real",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }]]
    : [["list"]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    video: "off",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "node e2e/real/mock-github.mjs",
      url: "http://127.0.0.1:4199/health",
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command:
        'node e2e/real/prepare.mjs && npx wrangler dev -c wrangler.e2e.jsonc --local --port 8788 --persist-to .wrangler/e2e-state --var GITHUB_PRIVATE_KEY:"$(cat .wrangler/e2e-state/app-key.txt)"',
      url: `${BASE_URL}/healthz`,
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
