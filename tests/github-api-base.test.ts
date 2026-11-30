/**
 * `GITHUB_API_BASE` 覆盖点（e2e / GHES 用）的回归锁。
 *
 * 真实链路测试（e2e:real）会验证整条 Worker 链路；这里只钉两件事：
 * - 未配置 / 空值 → 恢复 `api.github.com`（生产默认不被测试污染）；
 * - 配置值去掉尾部斜杠，且 `githubRequest` 在调用时读到的是活绑定。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GITHUB_API_BASE,
  configureGithubApiBase,
  githubRequest,
} from "../src/github/http";

afterEach(() => {
  configureGithubApiBase(null);
  vi.unstubAllGlobals();
});

describe("configureGithubApiBase", () => {
  it("未配置 / 空值 / 空白 → api.github.com", () => {
    configureGithubApiBase("http://127.0.0.1:4199/");
    expect(GITHUB_API_BASE).toBe("http://127.0.0.1:4199");

    configureGithubApiBase(undefined);
    expect(GITHUB_API_BASE).toBe("https://api.github.com");

    configureGithubApiBase("   ");
    expect(GITHUB_API_BASE).toBe("https://api.github.com");
  });

  it("githubRequest 不带 base 时使用覆盖值，并去掉尾部斜杠", async () => {
    configureGithubApiBase("http://127.0.0.1:4199///");

    let seen = "";
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      seen = String(input);
      return new Response("{}", { status: 200 });
    });

    await githubRequest({ token: "t", path: "/user/installations" });

    expect(seen).toBe("http://127.0.0.1:4199/user/installations");
  });

  it("显式 base 优先于覆盖值（OAuth 走 github.com 不受影响）", async () => {
    configureGithubApiBase("http://127.0.0.1:4199");

    let seen = "";
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      seen = String(input);
      return new Response("{}", { status: 200 });
    });

    await githubRequest({
      token: "t",
      path: "/login/oauth/access_token",
      base: "https://github.com",
    });

    expect(seen).toBe("https://github.com/login/oauth/access_token");
  });
});
