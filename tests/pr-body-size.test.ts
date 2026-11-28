/**
 * PR 正文长度约束（DESIGN §14.2 / D18）。
 *
 * 正文模板每个文件一行：`| path | before | after | percent |`，固定开销约 39 字符，
 * 其余是路径长度。GitHub 对 issue/PR 正文有长度上限（经验值 65,536 字符，超出 422）
 * ——这条算术就是“单 PR 装不下大仓、必须分片”的全部理由，所以钉在这里。
 */
import { describe, expect, it } from "vitest";

import { createPrBody } from "../src/ux/templates";

/** GitHub 正文上限（经验值；落地前需一次真仓 422 确认）。 */
const BODY_LIMIT = 65_536;

function renderBody(rowCount: number, pathLength: number): string {
  const name = (i: number) =>
    `assets/images/2024/photo-${String(i).padStart(4, "0")}.png`
      .slice(0, pathLength)
      .padEnd(pathLength, "x");

  const stats = Array.from({ length: rowCount + 1 }, (_, i) => ({
    name: i === 0 ? "*Total" : name(i),
    before: "1,234.56kb",
    after: "987.65kb",
    percent: 25,
  }));
  return createPrBody(stats);
}

describe("PR 正文长度（§14.2）", () => {
  it("每多一个文件约 39 字符 + 路径长度", () => {
    const short = renderBody(500, 40).length;
    const long = renderBody(500, 60).length;
    // 路径长度 1:1 计入总量：500 行 × 20 字符差
    expect(long - short).toBe(500 * 20);

    // 固定开销 = 每行长度减去路径长度（约 39 字符）
    const overhead = short / 500 - 40;
    expect(overhead).toBeGreaterThan(35);
    expect(overhead).toBeLessThan(45);
    expect(short).toBeLessThan(BODY_LIMIT);
  });

  it("当前 500 上限在 60 字符路径下仍然安全", () => {
    expect(renderBody(500, 60).length).toBeLessThan(BODY_LIMIT);
  });

  it("900 个文件即使用 40 字符路径也会超（提高上限解决不了大仓）", () => {
    expect(renderBody(900, 40).length).toBeGreaterThan(BODY_LIMIT);
  });

  it("800 个文件配 60 字符路径就超（所以“提到 800”不安全）", () => {
    expect(renderBody(800, 60).length).toBeGreaterThan(BODY_LIMIT);
  });
});
