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
  PR_SOURCE_BYTES_BUDGET,
  assembleStickyShards,
  estimatePrBodyChars,
  planDeliverableWave,
  planFreshShards,
  planWave,
  trimShards,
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

  it('片数硬顶 20 改为"延后"：3000 张 @50 = 60 片，本轮只做 20 片', () => {
    const items = Array.from({ length: 3000 }, (_, i) => item(i));
    // 切片本身不做硬顶（放大片会突破字节预算）
    expect(shardForPullRequests(items, { maxFilesPerPr: 50 })).toHaveLength(60);

    const wave = planWave(items, 50);
    expect(wave.shards).toHaveLength(MAX_PR_SHARDS);
    expect(wave.shards[0].items).toHaveLength(50);
    expect(wave.deferredShards).toBe(40);
    expect(wave.deferred).toHaveLength(3000 - MAX_PR_SHARDS * 50);
  });

  it("自定义预算与片数上限可注入（测试/未来配置化）", () => {
    const many = Array.from({ length: 1000 }, (_, i) => item(i, 6));
    expect(shardForPullRequests(many, { maxFilesPerPr: 50 })).toHaveLength(20);
    expect(planWave(many, 50, { maxShards: 3 }).shards).toHaveLength(3);
    expect(planWave(many, 50, { maxShards: 3 }).deferred).toHaveLength(850);

    // 上限不制造切片：10 张、上限 2 仍然是 1 片
    const ten = Array.from({ length: 10 }, (_, i) => item(i));
    expect(planWave(ten, 200, { maxShards: 2 }).shards).toHaveLength(1);

    // 预算压得很低时按字符切
    expect(
      planWave(ten, 200, { bodyBudgetChars: 500, maxShards: 100 }).shards,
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

  it("commit 步骤里切片，且多片使用片名作为分支名", () => {
    const commitAt = workflow.indexOf('"commit"');
    const planAt = workflow.indexOf("planPrShards(");
    expect(commitAt).toBeGreaterThan(-1);
    expect(planAt).toBeGreaterThan(commitAt);
    // §14.25：逐片投递在独立步骤体（deliverShard）里，分支名来自计划里的片名。
    const shardFn = workflow.slice(
      workflow.indexOf("async function deliverShard("),
      workflow.indexOf("export class OptimizeRun"),
    );
    expect(shardFn).toContain("heads/${shard.branch}");
  });

  it("超预算分片改走 REST 通道（§14.14：大图必须能交付）", () => {
    // §14.25：投递体在 deliverShard（`commit-shard-{i}` 步骤里调用），不在 `commit` 步内。
    const shardFn = workflow.slice(
      workflow.indexOf("async function deliverShard("),
      workflow.indexOf("export class OptimizeRun"),
    );
    expect(shardFn).toContain("deliveryRoute(");
    expect(shardFn).toContain("deliverShardViaRest(");
    // REST 通道本体在模块级 helper 里（blob 单独上传 → 只带 sha 的树 → commit）
    const helperAt = workflow.indexOf("async function deliverShardViaRest");
    expect(helperAt).toBeGreaterThan(-1);
    const helper = workflow.slice(helperAt);
    expect(helper).toContain("createBlob(");
    expect(helper).toContain("createTreeWithShas(");
    expect(helper).toContain("createCommit(");
  });

  it("scan 只用新图竞争空闲片位，commit 用粘性装配（§14.24）", () => {
    const scanAt = workflow.indexOf('"scan-tree"');
    const commitAt = workflow.indexOf('"commit"');
    const openPrAt = workflow.indexOf('step.do("open-pr"');
    // §14.24：重放固定留在产物分支，新图只看空闲片位；不再把它们混在一起重排。
    expect(workflow.slice(scanAt, commitAt)).toContain("planFreshShards(");
    expect(workflow.slice(scanAt, commitAt)).not.toContain(
      "planDeliverableWave(",
    );
    expect(workflow.slice(commitAt, openPrAt)).toContain(
      "assembleStickyShards(",
    );
    // 截断树 / 新图装不下时仍回退旧装配。
    expect(workflow.slice(commitAt, openPrAt)).toContain("trimShards(");
    expect(workflow.slice(commitAt, openPrAt)).toContain("MAX_PR_SHARDS");
  });

  it("optimize 按源字节切块，整块失败后逐张兜底（§14.16 内存隔离）", () => {
    const scanAt = workflow.indexOf('"scan-tree"');
    const commitAt = workflow.indexOf('"commit"');
    const optimize = workflow.slice(scanAt, commitAt);
    expect(optimize).toContain("planOptimizeUnits(");
    expect(optimize).toContain("`optimize-image-${index}-${j}`");
    expect(optimize).toContain("STEP_CONFIG.optimizeSingle");
    expect(optimize).toContain("isMemoryLimitError(");
  });

  it("digest issue 上报接线（§2.2 D21）", () => {
    expect(workflow).toContain('step.do("report-skips"');
    expect(workflow).toContain("decideReportAction(");
    expect(workflow).toContain("renderSkipReportBody(");
    expect(workflow).toContain("saveReportState(");
  });

  it("跳过判定先于投递（§14.18 波次重传：内容已在 tip 就不重传）", () => {
    const commitAt = workflow.indexOf('"commit"');
    const openPrAt = workflow.indexOf('step.do("open-pr"');
    const commit = workflow.slice(commitAt, openPrAt);
    const matchAt = commit.indexOf("shardMatchesTip(");
    const deliverAt = commit.indexOf("deliverShardViaRest(");
    expect(matchAt).toBeGreaterThan(-1);
    expect(deliverAt).toBeGreaterThan(-1);
    // 先判"内容已在 tip"，再走上传/建树；顺序反了白烧配额。
    expect(matchAt).toBeLessThan(deliverAt);
  });

  it("open-pr 步骤按片循环，单片仍走旧路径", () => {
    const openPrAt = workflow.indexOf('step.do("open-pr"');
    expect(openPrAt).toBeGreaterThan(-1);
    const openPr = workflow.slice(openPrAt);
    expect(openPr).toContain("shards && shards.length > 0");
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

describe("字节闸门（§14.12：交付天花板是字节不是张数）", () => {
  const MB = 1024 * 1024;
  const sized = (i: number, bytes: number) => ({
    path: `img/${String(i).padStart(5, "0")}.jpg`,
    beforeBytes: bytes,
  });

  it("大图按字节切，而不是按张数：3 张 11MB → 3 片", () => {
    // 两张 11MB = 22MB > 20MB 预算（§14.20），所以每片只能 1 张。
    const items = [sized(1, 11 * MB), sized(2, 11 * MB), sized(3, 11 * MB)];
    const shards = shardForPullRequests(items, { maxFilesPerPr: 200 });
    expect(shards.map((s) => s.length)).toEqual([1, 1, 1]);
  });

  it("小图仍然按张数切（字节远没到上限）", () => {
    const items = Array.from({ length: 450 }, (_, i) => sized(i, 20 * 1024));
    const shards = shardForPullRequests(items, { maxFilesPerPr: 200 });
    expect(shards.map((s) => s.length)).toEqual([200, 200, 50]);
  });

  it("两个上限同时生效：谁先到谁收口", () => {
    // 5 张 3MB：字节上限 10MB → 每片 3 张（3+3+3=9 ≤ 10，再加就 12）
    const items = Array.from({ length: 5 }, (_, i) => sized(i, 3 * MB));
    const shards = shardForPullRequests(items, {
      maxFilesPerPr: 4,
      maxBytesPerPr: 10 * MB,
    });
    expect(shards.map((s) => s.length)).toEqual([3, 2]);
  });

  it("单张就超预算 → 独占一片（不丢文件、不死循环）", () => {
    const items = [sized(1, 25 * MB), sized(2, 1 * MB)];
    const shards = shardForPullRequests(items, { maxFilesPerPr: 200 });
    expect(shards.map((s) => s.map((x) => x.path))).toEqual([
      [items[0].path],
      [items[1].path],
    ]);
  });

  it("默认字节预算 = GraphQL 产物上限（源字节是产物的安全上界）", () => {
    expect(PR_SOURCE_BYTES_BUDGET).toBe(20 * 1024 * 1024);
    const items = Array.from({ length: 40 }, (_, i) => sized(i, 11 * MB));
    const wave = planWave(items, 200);
    // 每片 1 张（11MB；两张 22MB > 20MB），40 片 → 本轮 20 片、延后 20 张
    expect(wave.shards).toHaveLength(MAX_PR_SHARDS);
    expect(wave.deferred).toHaveLength(20);
  });

  it("§14.20：壁纸尺寸（5.3MB 源）每片 3 张，而不是 1 张", () => {
    const items = Array.from({ length: 6 }, (_, i) =>
      sized(i, Math.round(5.3 * MB)),
    );
    const shards = shardForPullRequests(items, { maxFilesPerPr: 200 });
    expect(shards.map((s) => s.length)).toEqual([3, 3]);
  });

  it('trimShards 只延后"全是新优化"的片，含重放的片必须保留', () => {
    type Item = { path: string; kind: "opt" | "replay" };
    const opt = (p: string): Item => ({ path: p, kind: "opt" });
    const replay = (p: string): Item => ({ path: p, kind: "replay" });
    const shards = [
      { branch: "imgbot", items: [opt("a")] },
      { branch: "imgbot-2", items: [replay("b")] },
      { branch: "imgbot-3", items: [opt("c")] },
    ];

    const trimmed = trimShards(shards, 2, (item) => item.kind === "opt");
    expect(trimmed.shards.map((s) => s.branch)).toEqual(["imgbot", "imgbot-2"]);
    expect(trimmed.deferred.map((i) => i.path)).toEqual(["c"]);
  });
});

describe("§14.22：扫描期与提交期用同一份分片计划", () => {
  const MB = 1024 * 1024;
  const item = (kind: "opt" | "replay", i: number, mb: number) => ({
    kind,
    path: `${kind === "replay" ? "a" : "b"}/${String(i).padStart(4, "0")}.jpg`,
    beforeBytes: mb * MB,
  });

  it("重放占满 20 片时，一张新图都不优化（旧实现会白优化尾部新图）", () => {
    // 100 张重放 × 5MB：每片 4 张（20MB）→ 25 片，前 20 片全是重放
    const items = [
      ...Array.from({ length: 100 }, (_, i) => item("replay", i, 5)),
      ...Array.from({ length: 10 }, (_, i) => item("opt", i, 5)),
    ];
    const wave = planDeliverableWave(items, 200);
    expect(wave.fresh).toHaveLength(0);
    expect(wave.deferredFresh).toBe(10);
    expect(wave.deferredShards).toBeGreaterThan(0);
  });

  it("重放占 10 片时，新图只取前 10 片能装下的部分", () => {
    // 40 张重放 = 10 片；80 张新图 = 20 片。合计 30 片 → 只剩 10 片给新图 = 40 张
    const items = [
      ...Array.from({ length: 40 }, (_, i) => item("replay", i, 5)),
      ...Array.from({ length: 80 }, (_, i) => item("opt", i, 5)),
    ];
    const wave = planDeliverableWave(items, 200);
    expect(wave.fresh).toHaveLength(40);
    expect(wave.deferredFresh).toBe(40);
  });

  it("装得下时全部优化，一件不延后", () => {
    const items = [
      ...Array.from({ length: 8 }, (_, i) => item("replay", i, 5)),
      ...Array.from({ length: 12 }, (_, i) => item("opt", i, 5)),
    ];
    const wave = planDeliverableWave(items, 200);
    expect(wave.fresh).toHaveLength(12);
    expect(wave.deferredFresh).toBe(0);
    expect(wave.deferredShards).toBe(0);
  });

  it("提交期不算白丢：选中的新图 + 全部重放重切后 ≤ 20 片", () => {
    const items = [
      ...Array.from({ length: 40 }, (_, i) => item("replay", i, 5)),
      ...Array.from({ length: 80 }, (_, i) => item("opt", i, 5)),
    ];
    const wave = planDeliverableWave(items, 200);
    const replays = items.filter((i) => i.kind === "replay");
    const commitShards = planPrShards([...replays, ...wave.fresh], 200);
    expect(commitShards.length).toBeLessThanOrEqual(MAX_PR_SHARDS);
  });

  it("回归（run 0373477b）：排在 cap 之后的重放会挤掉新图，必须按提交期计划选", () => {
    // 15 张 11MB 重放（路径在后，每片 1 张）+ 40 张 5MB 新图（路径在前，每片 4 张）。
    // 旧实现只看"扫描期前 20 片"→ 40 张新图全入选；提交期合片 25 片 → 尾部 5 片新图被丢。
    const items = [
      ...Array.from({ length: 15 }, (_, i) => item("replay", i, 11)),
      ...Array.from({ length: 40 }, (_, i) => item("opt", i, 5)),
    ];
    const wave = planDeliverableWave(items, 200);
    const replays = items.filter((i) => i.kind === "replay");
    const commitShards = planPrShards([...replays, ...wave.fresh], 200);
    expect(commitShards.length).toBeLessThanOrEqual(MAX_PR_SHARDS);
    // 关键不变式：选中的新图 + 全部重放，按提交期规则重切必须装得下；
    // 且确实有一部分新图被延后（不是把 40 张全选进来再丢）。
    expect(wave.deferredFresh).toBeGreaterThan(0);
    expect(wave.fresh.length + wave.deferredFresh).toBe(40);
  });
});

describe("§14.24 粘性分片：新图只竞争空闲片位", () => {
  const freshItem = (i: number, bytes = 1_000) => ({
    path: `fresh/${String(i).padStart(4, "0")}.jpg`,
    beforeBytes: bytes,
  });

  it("planFreshShards：装得下全取，按现有规则切片", () => {
    const plan = planFreshShards(
      Array.from({ length: 201 }, (_, i) => freshItem(i)),
      200,
      20,
    );
    expect(plan.shards.map((s) => s.length)).toEqual([200, 1]);
    expect(plan.deferredFresh).toBe(0);
  });

  it("planFreshShards：超出片位的新图延后", () => {
    const plan = planFreshShards(
      Array.from({ length: 300 }, (_, i) => freshItem(i)),
      50,
      2,
    );
    expect(plan.shards).toHaveLength(2);
    expect(plan.shards.flat()).toHaveLength(100);
    expect(plan.deferredFresh).toBe(200);
  });

  it("planFreshShards：片位上限为 0 时全部延后", () => {
    const plan = planFreshShards([freshItem(0), freshItem(1)], 200, 0);
    expect(plan.shards).toEqual([]);
    expect(plan.deferredFresh).toBe(2);
  });

  type Replay = { path: string; branch: string; beforeBytes: number };
  const replay = (
    path: string,
    branch: string,
    beforeBytes = 800,
  ): Replay => ({ path, branch, beforeBytes });

  it("assembleStickyShards：重放按分支分组，组内/组间稳定排序", () => {
    const result = assembleStickyShards({
      replays: [
        replay("b.png", "imgbot"),
        replay("z.png", "imgbot-2"),
        replay("a.png", "imgbot"),
      ],
      fresh: [],
      maxFilesPerPr: 200,
      branchesInUse: ["imgbot-2", "imgbot"],
      maxShards: MAX_PR_SHARDS,
    });

    expect(result.deferredFresh).toBe(0);
    expect(result.shards.map((s) => s.branch)).toEqual(["imgbot", "imgbot-2"]);
    expect(result.shards[0].replays.map((r) => r.path)).toEqual([
      "a.png",
      "b.png",
    ]);
    expect(result.shards[1].replays.map((r) => r.path)).toEqual(["z.png"]);
    expect(result.shards.every((s) => s.fresh.length === 0)).toBe(true);
  });

  it("assembleStickyShards：新图跳过已占用分支名（imgbot/imgbot-2 → imgbot-3）", () => {
    const result = assembleStickyShards({
      replays: [replay("a.png", "imgbot")],
      fresh: [freshItem(0), freshItem(1)],
      maxFilesPerPr: 200,
      branchesInUse: ["imgbot-2", "imgbot"],
      maxShards: MAX_PR_SHARDS,
    });

    expect(result.shards.map((s) => s.branch)).toEqual([
      "imgbot",
      "imgbot-3",
    ]);
    expect(result.shards[1].fresh.map((f) => f.path)).toEqual([
      "fresh/0000.jpg",
      "fresh/0001.jpg",
    ]);
    expect(result.deferredFresh).toBe(0);
  });

  it("assembleStickyShards：没有空闲片位时新图全延后，重放原样保留", () => {
    const replays = [
      replay("a.png", "imgbot"),
      replay("b.png", "imgbot-2"),
    ];
    const result = assembleStickyShards({
      replays,
      fresh: [freshItem(0), freshItem(1)],
      maxFilesPerPr: 200,
      branchesInUse: ["imgbot", "imgbot-2"],
      maxShards: 2,
    });

    expect(result.shards.map((s) => s.branch)).toEqual(["imgbot", "imgbot-2"]);
    expect(result.shards.flatMap((s) => s.replays)).toEqual(replays);
    expect(result.shards.every((s) => s.fresh.length === 0)).toBe(true);
    expect(result.deferredFresh).toBe(2);
  });

  it("assembleStickyShards：打乱输入顺序结果一致", () => {
    const replays = [
      replay("c.png", "imgbot-3"),
      replay("a.png", "imgbot"),
      replay("b.png", "imgbot-2"),
    ];
    const fresh = [freshItem(0), freshItem(1), freshItem(2)];
    const ordered = assembleStickyShards({
      replays,
      fresh,
      maxFilesPerPr: 2,
      branchesInUse: ["imgbot", "imgbot-3"],
      maxShards: MAX_PR_SHARDS,
    });
    const shuffled = assembleStickyShards({
      replays: [...replays].reverse(),
      fresh: [...fresh].reverse(),
      maxFilesPerPr: 2,
      branchesInUse: ["imgbot-3", "imgbot"],
      maxShards: MAX_PR_SHARDS,
    });

    expect(shuffled).toEqual(ordered);
  });

  it("assembleStickyShards：只有非 imgbot 的重放时仍留在原分支", () => {
    const result = assembleStickyShards({
      replays: [replay("a.png", "imgbot-2")],
      fresh: [],
      maxFilesPerPr: 200,
      branchesInUse: ["imgbot-2"],
      maxShards: MAX_PR_SHARDS,
    });

    expect(result.shards).toHaveLength(1);
    expect(result.shards[0].branch).toBe("imgbot-2");
    expect(result.deferredFresh).toBe(0);
  });
});
