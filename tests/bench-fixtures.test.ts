/**
 * 基准语料与测试夹具必须保持"未优化"状态（2026-11-29 事故回归）。
 *
 * 事故：本仓库装了自家 App，且根目录没有 `.imgbotconfig` → 2026-11-29 的
 * `[ImgBot] Optimize images` 提交（`6681ab1`）把 `bench/corpus/` 与 `tests/fixtures/`
 * 就地压了一遍：`15-svg-verbose.svg` 少了 2176 行，`tests/fixtures/shot.png` 从
 * 52,810B 变成 7,421B，`bench/corpus/06-png-photo.png` 从 1,468,365B 变成 917,380B。
 * 后果：`bench/RESULTS.md` 的 Before 列与仓库里的语料对不上，重跑基准全是
 * `skipped:not_smaller`（每个"输入"已经是压缩后的产物）。
 *
 * 修法两道：`.imgbotconfig` 把两棵树排除在外（根因），本测试钉住生成器的输出形态
 * （兜底）——语料哪天又被就地压了，这里先红。
 *
 * 阈值取宽松范围（不是逐字节 golden）：跨 sharp 版本重新生成时字节会小幅漂移，
 * 但"是否已经被压过"差着一到两个数量级，不会被漂移骗过。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  compileIgnorePatterns,
  isPathIgnored,
  parseImgbotConfig,
} from "../src/config/imgbotconfig";

const size = (path: string) => readFileSync(path).byteLength;

describe("基准语料/测试夹具保持未优化", () => {
  it("15-svg-verbose.svg 仍是 verbose 素材（svgo 收益来自它的冗余）", () => {
    const svg = readFileSync("bench/corpus/15-svg-verbose.svg", "utf8");
    // 被压过的版本只剩 100 行左右；生成器产出 2000+ 行。
    expect(svg.split("\n").length).toBeGreaterThan(1500);
    expect(size("bench/corpus/15-svg-verbose.svg")).toBeGreaterThan(60_000);
  });

  it("PNG 语料仍是生成器原始体积（压缩后会差一个数量级）", () => {
    expect(size("bench/corpus/06-png-photo.png")).toBeGreaterThan(1_400_000);
    expect(size("bench/corpus/07-png-screenshot.png")).toBeGreaterThan(25_000);
    expect(size("bench/corpus/11-png-gradient.png")).toBeGreaterThan(50_000);
  });

  it("测试夹具 shot.png 保留原始字节数（优化后会从 52,810 掉到 7,421）", () => {
    expect(size("tests/fixtures/shot.png")).toBeGreaterThan(40_000);
    expect(size("tests/fixtures/photo.jpg")).toBeGreaterThan(700_000);
  });

  it("`.imgbotconfig` 把 bench/ 与 tests/fixtures/ 排除在优化之外", () => {
    const config = parseImgbotConfig(readFileSync(".imgbotconfig", "utf8"));
    const patterns = compileIgnorePatterns(config.ignoredFiles);

    for (const path of [
      "bench/corpus/06-png-photo.png",
      "bench/photo.jpg",
      "tests/fixtures/shot.png",
    ]) {
      expect(isPathIgnored(path, patterns)).toBe(true);
    }
    // 反例：源码与文档仍归 App 管（别把排除写宽了）
    expect(isPathIgnored("public/docs/index.html", patterns)).toBe(false);
    expect(isPathIgnored("src/ux/templates.ts", patterns)).toBe(false);
  });
});
