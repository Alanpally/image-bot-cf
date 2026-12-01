/**
 * `.dev.vars.example` 必须把**跑起来必需**的变量都列出来（2026-12-01 回归）。
 *
 * 事故：模板里只有 App 三项（ID / 私钥 / webhook secret）+ session key，漏了仪表盘的
 * OAuth 凭据（`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`）。照模板复制的新环境能收 webhook、
 * 能跑优化，但一点登录就命中 `auth.ts` 的
 * "GitHub OAuth credentials are missing or invalid" —— 而 README 的 self-hosting 步骤里
 * 明明列了这两个 secret。模板是"复制即可用"的入口，漏项等于让新环境卡在第一步。
 *
 * 这里只钉**必需**项：可选项（slug / base url / 配额 / listing）允许缺失，
 * 因为代码里都有兜底；但必需项缺一个，某个入口就一定是坏的。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const REQUIRED = [
  "GITHUB_APP_ID",
  "GITHUB_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  // 仪表盘 OAuth：缺这两个 → 登录页点下去就是 500
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
] as const;

const template = readFileSync(".dev.vars.example", "utf8");

describe(".dev.vars.example 完整性", () => {
  it.each(REQUIRED)("%s 在模板里有一行占位", (key) => {
    expect(template).toMatch(new RegExp(`^${key}=`, "m"));
  });

  it("加密密钥也在模板里（生产必须配，留空 = 明文开发模式）", () => {
    expect(template).toMatch(/^SESSION_ENCRYPTION_KEY=/m);
    // 注释里给出生成方式，避免用户随手填一个弱 key
    expect(template).toContain("randomBytes(32)");
  });

  it("模板不含任何真实值（全部是空占位）", () => {
    for (const line of template.split(/\r?\n/)) {
      if (!/^[A-Z_]+=/.test(line)) continue;
      expect(line).toMatch(/^[A-Z_]+=$/);
    }
  });
});
