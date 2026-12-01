/**
 * 静态资源完整性护栏（2026-11-18 事故回归：批量改样式脚本丢了 `}`，
 * 整页 CSS 报废而单测/e2e 全绿）。只做廉价的结构断言，不做像素级校验。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(p, "utf8");

describe("public/ 静态资源完整性", () => {
  it("styles.css 花括号配平（丢 } = 整页裸奔）", () => {
    const css = read("public/styles.css");
    expect(css.length).toBeGreaterThan(1000);
    expect(css.split("{").length - 1).toBe(css.split("}").length - 1);
  });

  it("入口 HTML 引用的脚本/样式真实存在", () => {
    const html = read("public/index.html");
    expect(html).toContain('src="/app.js"');
    expect(html).toContain('href="/styles.css"');
    expect(read("public/app.js").length).toBeGreaterThan(1000);
  });

  it("docs 页存在且带标题（资产层 /docs/ 路由的实体）", () => {
    const docs = read("public/docs/index.html");
    expect(docs).toContain("<title>ImageBot documentation</title>");
  });

  it("法务页存在且可被资产层直接返回（Marketplace 必填链接）", () => {
    const title = (html: string) =>
      html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
    const privacy = read("public/privacy.html");
    const terms = read("public/terms.html");

    for (const [page, expected, date] of [
      [privacy, "Privacy policy", "2026-11-18"],
      [terms, "Terms of service", "2026-12-01"],
    ] as const) {
      expect(title(page)).toContain(expected);
      expect(page).toContain('href="/styles.css"');
      expect(page).toContain('href="/legal.css"');
      expect(page).toContain(`Effective date: ${date}`);
      // 资产层 CSP 为 script-src 'self'，法务页不需要也不允许内联脚本。
      expect(page).not.toContain("<script");
    }

    expect(privacy).toContain("<table");
    const css = read("public/legal.css");
    expect(css.length).toBeGreaterThan(200);
    expect(css.split("{").length - 1).toBe(css.split("}").length - 1);
  });

  it("_headers 覆盖安全头五件套（资产层 CSP 来源）", () => {
    const headers = read("public/_headers");
    for (const name of [
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Content-Security-Policy",
      "Referrer-Policy",
      "Permissions-Policy",
    ]) {
      expect(headers).toContain(name);
    }
  });
});

describe("文案与分片契约一致（D18/D19）", () => {
  const readme = read("README.md");
  const docs = read("public/docs/index.html");

  it("README 与 docs 都写了 maxFilesPerPr 与默认 200", () => {
    for (const [name, text] of [
      ["README", readme],
      ["docs", docs],
    ] as const) {
      expect(`${name}:${text.includes("maxFilesPerPr")}`).toBe(`${name}:true`);
      expect(`${name}:${text.includes("200")}`).toBe(`${name}:true`);
    }
  });

  it("不再宣传“单个 PR / 最多 500 张”（已改为默认 200、可多 PR）", () => {
    for (const text of [readme, docs]) {
      expect(text).not.toMatch(/single pull request carries at most 500/i);
      expect(text).not.toMatch(/at most 500 files/i);
      expect(text).not.toMatch(/Opens a single `\[ImgBot\]/i);
    }
  });

  it("docs 的配置字段清单包含 maxFilesPerPr", () => {
    expect(docs).toContain("<code>maxFilesPerPr</code>");
  });
});
