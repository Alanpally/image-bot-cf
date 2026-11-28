/**
 * D18/D19：巨仓分批 PR 的切片与配置（DESIGN §14）。
 *
 * 契约：
 *   1. 先按路径排序再切（跨轮稳定）；
 *   2. 每片 ≤ maxFilesPerPr 图 且 估算正文 ≤ 预算；
 *   3. 片数硬顶 20（配置不能突破）；
 *   4. 空输入 → 不开 PR；装得下 → 单片（旧行为不变）。
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_FILES_PER_PR,
  MAX_FILES_PER_PR,
  MIN_FILES_PER_PR,
  clampMaxFilesPerPr,
  parseImgbotConfig,
} from "../src/config/imgbotconfig";
import {
  MAX_PR_SHARDS,
  PR_BODY_CHAR_BUDGET,
  estimatePrBodyChars,
  shardForPullRequests,
} from "../src/workflow/logic";

const item = (i: number, pad = 5) => ({
  path: `img/${String(i).padStart(pad, "0")}.png`,
});

describe("maxFilesPerPr 配置（D19）", () => {
  it("缺省是 200", () => {
    expect(DEFAULT_MAX_FILES_PER_PR).toBe(200);
    expect(parseImgbotConfig("{}").maxFilesPerPr).toBe(200);
    expect(parseImgbotConfig(null).maxFilesPerPr).toBe(200);
  });

  it("夹到 [50, 500]，非法值回落默认", () => {
    expect(MIN_FILES_PER_PR).toBe(50);
    expect(MAX_FILES_PER_PR).toBe(500);

    expect(parseImgbotConfig('{"maxFilesPerPr":49}').maxFilesPerPr).toBe(50);
    expect(parseImgbotConfig('{"maxFilesPerPr":501}').maxFilesPerPr).toBe(500);
    expect(parseImgbotConfig('{"maxFilesPerPr":120}').maxFilesPerPr).toBe(120);
    expect(parseImgbotConfig('{"maxFilesPerPr":0}').maxFilesPerPr).toBe(200);
    expect(parseImgbotConfig('{"maxFilesPerPr":-5}').maxFilesPerPr).toBe(200);
    expect(parseImgbotConfig('{"maxFilesPerPr":"80"}').maxFilesPerPr).toBe(200);
    expect(parseImgbotConfig('{"maxFilesPerPr":120.9}').maxFilesPerPr).toBe(
      120,
    );
  });

  it("clamp 函数本身：非有限值回落默认", () => {
    expect(clampMaxFilesPerPr(Number.NaN)).toBe(200);
    expect(clampMaxFilesPerPr(Number.POSITIVE_INFINITY)).toBe(200);
    expect(clampMaxFilesPerPr(9999)).toBe(500);
    expect(clampMaxFilesPerPr(1)).toBe(50);
  });
});

describe("shardForPullRequests（D18）", () => {
  it("空输入不开 PR；装得下仍是单片（旧行为不变）", () => {
    expect(shardForPullRequests([])).toEqual([]);
    expect(shardForPullRequests([item(1)])).toHaveLength(1);
    expect(
      shardForPullRequests(Array.from({ length: 200 }, (_, i) => item(i))),
    ).toHaveLength(1);
  });

  it("按 200 切：201 → 2 片，401 → 3 片", () => {
    expect(
      shardForPullRequests(Array.from({ length: 201 }, (_, i) => item(i))),
    ).toHaveLength(2);
    const three = shardForPullRequests(
      Array.from({ length: 401 }, (_, i) => item(i)),
    );
    expect(three).toHaveLength(3);
    expect(three.map((s) => s.length)).toEqual([200, 200, 1]);
  });

  it("先按路径排序：乱序输入得到相同的分组", () => {
    const ordered = Array.from({ length: 250 }, (_, i) => item(i));
    const shuffled = [...ordered].reverse();

    const a = shardForPullRequests(ordered).map((s) => s.map((x) => x.path));
    const b = shardForPullRequests(shuffled).map((s) => s.map((x) => x.path));
    expect(b).toEqual(a);
  });

  it("不丢不重：合并后等于排序后的全量", () => {
    const items = Array.from({ length: 517 }, (_, i) => item(i));
    const flat = shardForPullRequests(items)
      .flat()
      .map((x) => x.path);
    expect(flat).toEqual(items.map((x) => x.path).sort());
    expect(new Set(flat).size).toBe(items.length);
  });

  it("字符预算先于张数生效：长路径会提前切片", () => {
    const longPath = (i: number) => ({ path: `${"d/".repeat(300)}${i}.png` });
    const items = Array.from({ length: 500 }, (_, i) => longPath(i));
    const shards = shardForPullRequests(items, { maxFilesPerPr: 500 });

    expect(shards.length).toBeGreaterThan(1);
    for (const shard of shards) {
      expect(estimatePrBodyChars(shard.map((s) => s.path))).toBeLessThanOrEqual(
        PR_BODY_CHAR_BUDGET,
      );
    }
  });

  it("片数硬顶 20：配置 50、共 3000 张时也只开 20 片", () => {
    const items = Array.from({ length: 3000 }, (_, i) => item(i));
    const shards = shardForPullRequests(items, { maxFilesPerPr: 50 });

    expect(shards).toHaveLength(MAX_PR_SHARDS);
    expect(shards[0].length).toBe(Math.ceil(3000 / MAX_PR_SHARDS));
  });

  it("自定义预算与片数上限可注入（测试/未来配置化）", () => {
    // 上限只在“本来会超”时才起作用：1000 张、配置 50 → 否则 20 片，上限 3 → 3 片
    const many = Array.from({ length: 1000 }, (_, i) => item(i, 6));
    expect(
      shardForPullRequests(many, { maxFilesPerPr: 50, maxShards: 3 }),
    ).toHaveLength(3);

    // 上限不制造切片：10 张、上限 2 仍然是 1 片
    const ten = Array.from({ length: 10 }, (_, i) => item(i));
    expect(shardForPullRequests(ten, { maxShards: 2 })).toHaveLength(1);

    // 预算压得很低时按字符切
    expect(
      shardForPullRequests(ten, { bodyBudgetChars: 500, maxShards: 100 }),
    ).toHaveLength(10);
  });
});
