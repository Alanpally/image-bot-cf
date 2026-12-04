/**
 * GitHub 配额余量预警（§15.6）：低于 10% 时发 `github.rate_limit_low`。
 *
 * 只测传输层：不碰真网络，fetchImpl 返回带 `x-ratelimit-*` 头的 Response。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { githubRequest, resetRateLimitWarnForTest } from "../src/github/http";

const RESET_EPOCH = 1_800_000_000;
const RESET_ISO = "2027-01-15T08:00:00.000Z";

function response(headers: Record<string, string>): Response {
  return new Response("{}", { status: 200, headers });
}

function fetchReturning(res: Response) {
  return async () => res;
}

function warnRecords(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((record) => record.event === "github.rate_limit_low");
}

beforeEach(() => {
  resetRateLimitWarnForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("githubRequest rate limit warning", () => {
  it("remaining 低于 10% → github.rate_limit_low，带剩余/重置/资源", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await githubRequest({
      token: "t",
      path: "/repos/acme/site/pulls?per_page=100",
      fetchImpl: fetchReturning(
        response({
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "100",
          "x-ratelimit-reset": String(RESET_EPOCH),
          "x-ratelimit-resource": "core",
        }),
      ),
    });

    const records = warnRecords(warn);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: "github.rate_limit_low",
      method: "GET",
      path: "/repos/acme/site/pulls?per_page=100",
      status: 200,
      limit: 5000,
      remaining: 100,
      remaining_pct: 2,
      reset_at: RESET_ISO,
      resource: "core",
      level: "warn",
    });
  });

  it("余量充足 / 缺头 / limit=0 → 不发", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await githubRequest({
      token: "t",
      path: "/high",
      fetchImpl: fetchReturning(
        response({
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4000",
        }),
      ),
    });
    await githubRequest({
      token: "t",
      path: "/missing",
      fetchImpl: fetchReturning(response({})),
    });
    await githubRequest({
      token: "t",
      path: "/zero-limit",
      fetchImpl: fetchReturning(
        response({
          "x-ratelimit-limit": "0",
          "x-ratelimit-remaining": "0",
        }),
      ),
    });

    expect(warnRecords(warn)).toHaveLength(0);
  });

  it("同一 isolate 60 秒内只发一条（避免大 run 每请求一行）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const low = () =>
      response({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "100",
      });

    await githubRequest({
      token: "t",
      path: "/first",
      fetchImpl: async () => low(),
    });
    await githubRequest({
      token: "t",
      path: "/second",
      fetchImpl: async () => low(),
    });

    expect(warnRecords(warn)).toHaveLength(1);
  });
});
