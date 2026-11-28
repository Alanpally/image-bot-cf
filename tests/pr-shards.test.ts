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
import { readFileSync } from "node:fs";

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
  isShardBranch,
  planPrShards,
  planShardReconcile,
  shardBranch,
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
      shardForPullRequests(
        Array.from({ length: 201 }, (_, i) => item(i)),
        { maxFilesPerPr: 200 },
      ),
    ).toHaveLength(2);
    const three = shardForPullRequests(
      Array.from({ length: 401 }, (_, i) => item(i)),
      { maxFilesPerPr: 200 },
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

describe("分片分支名（D18：imgbot + imgbot-2…）", () => {
  it("第 0 片沿用 imgbot，其余递增编号", () => {
    expect(shardBranch(0)).toBe("imgbot");
    expect(shardBranch(1)).toBe("imgbot-2");
    expect(shardBranch(2)).toBe("imgbot-3");
  });

  it("识别自己的分片分支，拒绝近似名", () => {
    expect(isShardBranch("imgbot")).toBe(true);
    expect(isShardBranch("imgbot-2")).toBe(true);
    expect(isShardBranch("imgbot-10")).toBe(true);

    expect(isShardBranch("imgbot-staging-abc")).toBe(false);
    expect(isShardBranch("image-bot")).toBe(false);
    expect(isShardBranch("imgbot-")).toBe(false);
    expect(isShardBranch("imgbotx")).toBe(false);
  });

  it("planPrShards 把切片和分支名绑在一起", () => {
    const items = Array.from({ length: 450 }, (_, i) => item(i));
    const plan = planPrShards(items, 200);

    expect(plan.map((p) => p.branch)).toEqual([
      "imgbot",
      "imgbot-2",
      "imgbot-3",
    ]);
    expect(plan.map((p) => p.items.length)).toEqual([200, 200, 50]);
    // 不丢不重
    expect(plan.flatMap((p) => p.items.map((x) => x.path))).toEqual(
      items.map((x) => x.path).sort(),
    );
  });
});

describe("workflow 接线（D18 P2）", () => {
  const workflow = readFileSync("src/workflow/optimize-run.ts", "utf8");

  it("commit 步骤里切片，且多片使用 plan.branch 作为分支名", () => {
    const commitAt = workflow.indexOf('"commit"');
    const planAt = workflow.indexOf("planPrShards(");
    expect(commitAt).toBeGreaterThan(-1);
    expect(planAt).toBeGreaterThan(commitAt);
    expect(workflow).toContain("heads/${plan.branch}");
  });

  it("open-pr 步骤按片循环，单片仍走旧路径", () => {
    const openPrAt = workflow.indexOf('step.do("open-pr"');
    expect(openPrAt).toBeGreaterThan(-1);
    const openPr = workflow.slice(openPrAt);
    expect(openPr).toContain("shards && shards.length > 1");
    expect(openPr).toContain("findOpenPullByHead");
  });
});

describe("分片对账（D18 P3 · 方案 A）", () => {
  it("计划内保留、计划外清除，且不碰非分片分支", () => {
    expect(
      planShardReconcile(
        ["imgbot", "imgbot-2", "imgbot-3", "feature/x", "imgbot-staging-1"],
        ["imgbot", "imgbot-2"],
      ),
    ).toEqual({ keep: ["imgbot", "imgbot-2"], remove: ["imgbot-3"] });
  });

  it("所有片都合并完 → 全部清除（本轮没有要留的片）", () => {
    expect(planShardReconcile(["imgbot", "imgbot-2"], []).remove).toEqual([
      "imgbot",
      "imgbot-2",
    ]);
  });

  it("仓库里没有分片分支 → 无事可做", () => {
    expect(planShardReconcile([], ["imgbot"]).remove).toEqual([]);
  });

  it("cleanup 步骤确实调用对账（接线断言）", () => {
    const workflow = readFileSync("src/workflow/optimize-run.ts", "utf8");
    const cleanupAt = workflow.indexOf('step.do("cleanup"');
    expect(cleanupAt).toBeGreaterThan(-1);
    const cleanup = workflow.slice(cleanupAt);
    expect(cleanup).toContain("planShardReconcile(");
    // 计划外即清（当前计划包含重放，所以不会误伤待合并的 PR）
    expect(cleanup).toContain("closePull(");
  });
});
