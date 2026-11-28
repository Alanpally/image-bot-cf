/**
 * B3 回归锁：PR 模板对**所有套餐**免费（D2 / D17）。
 *
 * 对外承诺写在三处（README、`/docs/`、Marketplace listing）：`prTitle`/`prBody` 全员可用、
 * 没有套餐门槛。这里用两组断言把它钉住：
 *
 *   1. 行为：配置 → `prTemplateSettings()` → `createPrTitle`/`createPrBody` 全链路生效，
 *      包括空串覆盖（不是 falsy 回退）与 magic tag 展开；
 *   2. 结构：open-pr 步骤里不出现任何计费/套餐标识，`prTemplateSettings` 的签名不含
 *      env/账户参数 —— 想加 gating 必须先动这两处，断言就会变红。
 *
 * 诚实说明：真正的「整条 Workflow + 免费档环境」端到端测试需要 Workflow 测试基座
 * （仓库目前没有），所以第 2 组是结构断言，不是行为模拟。
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  createPrBody,
  createPrTitle,
  DEFAULT_PR_TITLE,
  prTemplateSettings,
} from "../src/ux/templates";

const read = (p: string) => readFileSync(p, "utf8");

/** 计费/套餐标识：出现在 PR 模板链路上即视为破坏承诺。 */
const BILLING_TOKENS =
  /BILLING_MODE|isMarketplaceBilling|marketplace_purchases|plan_id|privateCap/i;

describe("PR 模板全档免费（D2 回归锁）", () => {
  it("配置原样透传：空串也是覆盖，缺省是 undefined 而不是默认值", () => {
    expect(prTemplateSettings({})).toStrictEqual({
      prTitle: undefined,
      prBody: undefined,
    });
    expect(prTemplateSettings({ prTitle: "", prBody: "" })).toStrictEqual({
      prTitle: "",
      prBody: "",
    });
    expect(
      prTemplateSettings({ prTitle: "[Custom] shrink", prBody: "x" }),
    ).toStrictEqual({ prTitle: "[Custom] shrink", prBody: "x" });
  });

  it("标题/正文全链路生效，无需任何套餐上下文", () => {
    const settings = prTemplateSettings({
      prTitle: "[Custom] shrink",
      prBody: "ratio={optimization_ratio}",
    });

    expect(createPrTitle(settings)).toBe("[Custom] shrink");
    expect(
      createPrBody(
        [{ name: "a.png", before: "10.00kb", after: "5.00kb", percent: 50 }],
        settings,
      ).startsWith("ratio=Your image file size has been reduced by **50%**"),
    ).toBe(true);
  });

  it("空串覆盖生效（不是回退默认标题）", () => {
    expect(createPrTitle(prTemplateSettings({ prTitle: "" }))).toBe("");
    expect(createPrTitle(prTemplateSettings({}))).toBe(DEFAULT_PR_TITLE);
  });

  it("open-pr 步骤里没有任何计费/套餐判断", () => {
    const workflow = read("src/workflow/optimize-run.ts");
    const start = workflow.indexOf('step.do("open-pr"');
    expect(start).toBeGreaterThan(-1);

    const nextStep = workflow.indexOf('step.do("cleanup"', start);
    const block = workflow.slice(
      start,
      nextStep > start ? nextStep : undefined,
    );

    expect(block).toContain("prTemplateSettings(");
    // 防止退回内联组装 —— 那样就绕过了 prTemplateSettings 的签名约束。
    expect(block).not.toMatch(/prTitle:\s*loaded\.config\.prTitle/);
    expect(block).not.toMatch(BILLING_TOKENS);
  });

  it("prTemplateSettings 的签名不含 env / 账户 / 套餐参数", () => {
    const templates = read("src/ux/templates.ts");
    const sig =
      /export function prTemplateSettings\(([\s\S]*?)\)\s*:\s*PrTemplateSettings/.exec(
        templates,
      )?.[1] ?? "";

    expect(sig).not.toBe("");
    expect(sig).not.toMatch(/\b(env|account|installation|plan|tier)\b/i);
  });

  it("模板模块本身不依赖计费/配额实现", () => {
    const templates = read("src/ux/templates.ts");
    expect(templates).not.toMatch(BILLING_TOKENS);
    expect(templates).not.toMatch(/from "\.\.?\/(quota|billing|dashboard)/);
  });
});
