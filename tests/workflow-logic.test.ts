/**
 * `src/workflow/logic.ts` 纯函数向量（DESIGN.md §5.3 / §2.3 / §2.2）。
 *
 * 只测无副作用逻辑：分块边界、阈值门、repo 拆分、KB 换算、PR 统计组装。
 * 编排/DO 的 I/O 路径不在本文件（需 workerd harness，P2）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import {
  BATCH_SIZE,
  GRAPHQL_PRODUCT_CEILING,
  MAX_PR_IMAGES,
  MAX_PR_TOTAL_BYTES,
  buildImageStats,
  buildSkipSummary,
  bytesToKb,
  chunk,
  isMemoryLimitError,
  planOptimizeUnits,
  prPayloadOverflowNote,
  shouldAbortForTruncatedReplays,
  shouldSkipDisabled,
  shouldSkipPrivateQuota,
  splitOwnerRepo,
  classifyScanEntry,
  deliveryRoute,
  recoverableCommitFailure,
  isDefinitiveSkip,
  mapLimit,
  stagingRefForRun,
  sumSizes,
  thresholdGate,
  tipViolatesGuard,
  withinContainerInputCap,
  withinPrBudget,
  TOTAL_STAT_NAME,
  type CachedRow,
} from "../src/workflow/logic";
import { createPrBody } from "../src/ux/templates";

describe("chunk（§5.3 每块 ≤10 图）", () => {
  it("空输入得到空清单", () => {
    expect(chunk([])).toEqual([]);
    expect(chunk([], 3)).toEqual([]);
  });

  it("不足一块、恰好一块、跨块边界", () => {
    expect(chunk([1, 2, 3])).toEqual([[1, 2, 3]]);
    expect(chunk(Array.from({ length: 10 }, (_, i) => i))).toHaveLength(1);
    expect(chunk(Array.from({ length: 11 }, (_, i) => i))).toEqual([
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      [10],
    ]);
  });

  it("默认块大小是 10（= BATCH_SIZE）", () => {
    const entries = Array.from({ length: 25 }, (_, i) => i);
    const chunks = chunk(entries);
    expect(BATCH_SIZE).toBe(10);
    expect(chunks.map((c) => c.length)).toEqual([10, 10, 5]);
  });

  it("保持原顺序且不重复", () => {
    const entries = ["a", "b", "c", "d", "e"];
    expect(chunk(entries, 2)).toEqual([["a", "b"], ["c", "d"], ["e"]]);
    expect(chunk(entries, 2).flat()).toEqual(entries);
  });

  it("接受任意正块大小，拒绝非法块大小", () => {
    expect(chunk([1, 2, 3, 4], 1)).toEqual([[1], [2], [3], [4]]);
    expect(chunk([1, 2, 3, 4], 4)).toEqual([[1, 2, 3, 4]]);
    expect(chunk([1, 2, 3, 4], 9)).toEqual([[1, 2, 3, 4]]);
    expect(() => chunk([1], 0)).toThrow(RangeError);
    expect(() => chunk([1], -1)).toThrow(RangeError);
    expect(() => chunk([1], 1.5)).toThrow(RangeError);
  });
});

describe("planOptimizeUnits（§14.16 内存隔离：张数 + 源字节双闸门）", () => {
  const img = (size: number, path = `img-${size}.png`) => ({
    path,
    sha: "sha",
    size,
  });

  it("小图只受张数约束（与 chunk 行为一致）", () => {
    const small = Array.from({ length: 25 }, (_, i) => img(1_000, `s${i}.png`));
    expect(planOptimizeUnits(small).map((unit) => unit.length)).toEqual([
      10, 10, 5,
    ]);
  });

  it("4 张 7.3MB 高熵 PNG 各自独占单元（原 OOM 夹具）", () => {
    const big = Array.from({ length: 4 }, (_, i) =>
      img(7_300_000, `noise-${i}.png`),
    );
    const units = planOptimizeUnits(big);
    expect(units.map((unit) => unit.length)).toEqual([1, 1, 1, 1]);
    expect(units.flat()).toEqual(big);
  });

  it("单张超预算 → 独占一个单元，不丢不死循环", () => {
    const units = planOptimizeUnits([
      img(1_000, "a.png"),
      img(20 * 1024 * 1024, "huge.png"),
      img(1_000, "b.png"),
    ]);
    expect(units.map((unit) => unit.map((e) => e.path))).toEqual([
      ["a.png"],
      ["huge.png"],
      ["b.png"],
    ]);
  });

  it("源字节预算先到 → 提前收口（3MB × 3 → 2 + 1）", () => {
    const three = Array.from({ length: 3 }, (_, i) => img(3_000_000, `p${i}`));
    expect(
      planOptimizeUnits(three).map((unit) => unit.map((e) => e.path)),
    ).toEqual([["p0", "p1"], ["p2"]]);
  });

  it("保持输入顺序（块序 = 步骤序号，重放依赖确定性）", () => {
    const entries = [img(1), img(9_000_000), img(2), img(3)];
    expect(planOptimizeUnits(entries).flat()).toEqual(entries);
  });

  it("拒绝非法参数", () => {
    expect(() => planOptimizeUnits([img(1)], { maxFiles: 0 })).toThrow(
      RangeError,
    );
    expect(() => planOptimizeUnits([img(1)], { maxSourceBytes: 0 })).toThrow(
      RangeError,
    );
  });
});

describe("isMemoryLimitError（§14.16：只认内存墙，不吞其它故障）", () => {
  it("workerd 杀进程的错误文本", () => {
    expect(isMemoryLimitError(new Error("Worker exceeded memory limit."))).toBe(
      true,
    );
    expect(isMemoryLimitError(new RangeError("out of memory"))).toBe(true);
  });

  it("普通故障不误判", () => {
    expect(isMemoryLimitError(new Error("boom"))).toBe(false);
    expect(isMemoryLimitError({ code: 1102 })).toBe(false);
    expect(isMemoryLimitError(undefined)).toBe(false);
  });
});

describe("thresholdGate（§2.3 minKBReduced）", () => {
  it("≤0 恒过（无阈值），包括负值与 0 节省", () => {
    expect(thresholdGate(0, 0)).toBe(true);
    expect(thresholdGate(0, -50)).toBe(true);
    expect(thresholdGate(-1, -1e9)).toBe(true);
    expect(thresholdGate(-10, 0)).toBe(true);
  });

  it("默认 10KB：不足不过，恰好等于即过", () => {
    expect(thresholdGate(10, 9.99)).toBe(false);
    expect(thresholdGate(10, 10)).toBe(true);
    expect(thresholdGate(10, 10.01)).toBe(true);
    expect(thresholdGate(10, 0)).toBe(false);
  });

  it("负节省（不可能开 PR）不通过正阈值", () => {
    expect(thresholdGate(10, -3)).toBe(false);
    expect(thresholdGate(1, -0.0001)).toBe(false);
  });

  it("NaN 阈值按无阈值处理（与 config 解析只接受有限数一致）", () => {
    expect(thresholdGate(Number.NaN, 0)).toBe(true);
  });
});

describe("splitOwnerRepo（RunDescriptor.repo）", () => {
  it("拆出 owner / repo", () => {
    expect(splitOwnerRepo("imgbot/Imgbot")).toEqual({
      owner: "imgbot",
      repo: "Imgbot",
    });
    expect(splitOwnerRepo("  owner/name.png  ")).toEqual({
      owner: "owner",
      repo: "name.png",
    });
  });

  it("缺斜杠 / 空段 / 多段都视为描述符损坏", () => {
    for (const bad of ["", "owner", "owner/", "/name", "a/b/c", "  "]) {
      expect(() => splitOwnerRepo(bad)).toThrow();
    }
  });
});

describe("bytesToKb（§2.2 单位 = bytes/1024）", () => {
  it("按 1024 换算（double，不取整）", () => {
    expect(bytesToKb(0)).toBe(0);
    expect(bytesToKb(1024)).toBe(1);
    expect(bytesToKb(1536)).toBe(1.5);
    expect(bytesToKb(1023)).toBe(1023 / 1024);
    expect(bytesToKb(1024 * 1024)).toBe(1024);
  });
});

describe("buildImageStats（§2.2 PR 明细，`[0]` = Total 约定）", () => {
  it("无统计返回空数组", () => {
    expect(buildImageStats([])).toEqual([]);
  });

  it("单图：只有一行、无 Total（模板走单图特例）", () => {
    const stats = buildImageStats([
      { path: "img/logo.png", beforeKb: 234.56, afterKb: 123.45 },
    ]);

    expect(stats).toHaveLength(1);
    expect(stats[0]).toEqual({
      name: "img/logo.png",
      before: "234.56kb",
      after: "123.45kb",
      percent: 47.37,
    });
    expect(stats[0].name).not.toBe(TOTAL_STAT_NAME);
  });

  it("多图：`[0]` 是 Total 汇总，其后逐图，尺寸用 N2（千分位）", () => {
    const stats = buildImageStats([
      { path: "img/logo.png", beforeKb: 234.56, afterKb: 123.45 },
      { path: "docs/shot.jpg", beforeKb: 1000, afterKb: 864.2 },
    ]);

    expect(stats).toHaveLength(3);
    expect(stats[0]).toEqual({
      name: TOTAL_STAT_NAME,
      before: "1,234.56kb",
      after: "987.65kb",
      percent: 20,
    });
    expect(stats[1]).toEqual({
      name: "img/logo.png",
      before: "234.56kb",
      after: "123.45kb",
      percent: 47.37,
    });
    expect(stats[2]).toEqual({
      name: "docs/shot.jpg",
      before: "1,000.00kb",
      after: "864.20kb",
      percent: 13.58,
    });
  });

  it("percent 与原版 0.## 截断一致（最多两位小数、去尾零）", () => {
    const stats = buildImageStats([
      { path: "a.png", beforeKb: 100, afterKb: 90 },
      { path: "b.png", beforeKb: 100, afterKb: 75.9 },
    ]);

    // b: 24.1% → 数值 24.1（不是 24.1000001）；total: 17.05%
    expect(stats[2].percent).toBe(24.1);
    expect(stats[0].percent).toBe(17.05);
  });

  it("before 为 0 时 percent 归零（不产出 NaN）", () => {
    const stats = buildImageStats([
      { path: "empty.png", beforeKb: 0, afterKb: 0 },
      { path: "b.png", beforeKb: 0, afterKb: 0 },
    ]);

    expect(stats[0].percent).toBe(0);
    expect(stats[1].percent).toBe(0);
  });

  it("组装结果可直接喂给 createPrBody（多图出 Total 行）", () => {
    const stats = buildImageStats([
      { path: "img/logo.png", beforeKb: 234.56, afterKb: 123.45 },
      { path: "docs/shot.jpg", beforeKb: 1000, afterKb: 864.2 },
    ]);
    const body = createPrBody(stats);

    expect(body).toContain(
      "Your image file size has been reduced by **20%** 🎉",
    );
    expect(body).toContain("| img/logo.png | 234.56kb | 123.45kb | 47.37% |");
    expect(body).toContain(
      "| **Total :** | **1,234.56kb** | **987.65kb** | **20.00%** |",
    );
  });

  it("单图喂给 createPrBody 时没有 Total 行", () => {
    const body = createPrBody(
      buildImageStats([
        { path: "img/logo.png", beforeKb: 234.56, afterKb: 123.45 },
      ]),
    );

    expect(body).toContain("| img/logo.png | 234.56kb | 123.45kb | 47.37% |");
    expect(body).not.toContain("Total :");
  });
});

describe("sumSizes（D1 bytes_before / bytes_after / 阈值用 KB）", () => {
  it("累计字节并换算节省 KB", () => {
    expect(sumSizes([])).toEqual({ beforeBytes: 0, afterBytes: 0, savedKb: 0 });

    const summary = sumSizes([
      { beforeBytes: 4096, afterBytes: 2048 },
      { beforeBytes: 1024, afterBytes: 1024 },
    ]);
    expect(summary.beforeBytes).toBe(5120);
    expect(summary.afterBytes).toBe(3072);
    expect(summary.savedKb).toBe(2);
  });
});

describe("P1 修复辅助（staging ref 按 run 唯一 / tip 守卫复核）", () => {
  it("stagingRefForRun：含 run_id 且与共享名不同", () => {
    const ref = stagingRefForRun("abc-123");
    expect(ref).toBe("heads/imgbot-staging-abc-123");
    expect(stagingRefForRun("other")).not.toBe(ref);
  });

  it("tipViolatesGuard：快照与实测不一致（含出现/消失）→ 违约", () => {
    expect(tipViolatesGuard("aaa", "aaa")).toBe(false);
    expect(tipViolatesGuard(null, null)).toBe(false);
    expect(tipViolatesGuard("aaa", "bbb")).toBe(true);
    expect(tipViolatesGuard("aaa", null)).toBe(true);
    expect(tipViolatesGuard(null, "aaa")).toBe(true);
  });
});

describe("PR 负载预算（§4.3：张数 + 原始字节双上限）", () => {
  it("常量按任务书口径：500 张 / 20MB（= GraphQL 产物上限，§14.20）", () => {
    expect(MAX_PR_IMAGES).toBe(500);
    expect(MAX_PR_TOTAL_BYTES).toBe(20 * 1024 * 1024);
  });

  it("边界：恰好等于上限通过，超一个单位失败", () => {
    expect(withinPrBudget(MAX_PR_IMAGES, MAX_PR_TOTAL_BYTES)).toBe(true);
    expect(withinPrBudget(MAX_PR_IMAGES + 1, 0)).toBe(false);
    expect(withinPrBudget(0, MAX_PR_TOTAL_BYTES + 1)).toBe(false);
  });

  it("常规区间与空负载都通过", () => {
    expect(withinPrBudget(0, 0)).toBe(true);
    expect(withinPrBudget(1, 1)).toBe(true);
    expect(withinPrBudget(MAX_PR_IMAGES - 1, MAX_PR_TOTAL_BYTES - 1)).toBe(
      true,
    );
  });

  it("两个维度任一超限即不通过（张数够但体积爆、反之亦然）", () => {
    expect(withinPrBudget(MAX_PR_IMAGES + 1, 1)).toBe(false);
    expect(withinPrBudget(1, MAX_PR_TOTAL_BYTES + 1)).toBe(false);
  });
  it("支持自定义上限（便于测试/未来配置化）", () => {
    expect(withinPrBudget(2, 100, 2, 100)).toBe(true);
    expect(withinPrBudget(3, 100, 2, 100)).toBe(false);
    expect(withinPrBudget(2, 101, 2, 100)).toBe(false);
  });
});

describe("PR 载荷超限文案（D12③：skipped_payload 的 error 字段）", () => {
  it("带上实际数量、字节数与两个上限", () => {
    const note = prPayloadOverflowNote(612, 12_345_678);
    expect(note).toContain("pr_payload_too_large");
    expect(note).toContain("612 images");
    expect(note).toContain("12345678 bytes");
    expect(note).toContain(`(${MAX_PR_IMAGES} / ${MAX_PR_TOTAL_BYTES})`);
    // 用户得知道怎么自救
    expect(note).toContain("ignoredFiles");
    expect(note).toContain("minKBReduced");
  });

  it("自定义上限也如实写进文案", () => {
    expect(prPayloadOverflowNote(3, 101, 2, 100)).toContain("(2 / 100)");
  });
});

describe("容器输入硬上限（§6.3 / §14.25：>24MB 不送容器）", () => {
  it("24MB 是边界：等于通过，超一字节不通过", () => {
    const cap = 24 * 1024 * 1024;
    expect(withinContainerInputCap(0)).toBe(true);
    expect(withinContainerInputCap(cap)).toBe(true);
    expect(withinContainerInputCap(cap + 1)).toBe(false);
  });

  it("自定义上限（默认值可被调用方覆盖）", () => {
    expect(withinContainerInputCap(10, 10)).toBe(true);
    expect(withinContainerInputCap(11, 10)).toBe(false);
  });
});

describe("截断树丢重放的显式中止（P1 静默回滚修复）", () => {
  it("树被截断且确有重放被丢弃 → 中止（否则 PR 会静默退回原图）", () => {
    expect(shouldAbortForTruncatedReplays(true, 1)).toBe(true);
    expect(shouldAbortForTruncatedReplays(true, 37)).toBe(true);
  });

  it("树被截断但没有丢重放 → 不中止（截断本身不算失败）", () => {
    expect(shouldAbortForTruncatedReplays(true, 0)).toBe(false);
  });

  it("非截断树的缺失只是陈旧缓存行 → 不中止（交给后续轮自愈）", () => {
    expect(shouldAbortForTruncatedReplays(false, 5)).toBe(false);
    expect(shouldAbortForTruncatedReplays(false, 0)).toBe(false);
  });
});

describe("仪表盘停用开关的运行时语义（repos.enabled）", () => {
  it("显式 0（行存在且停用）→ 跳过本轮", () => {
    expect(shouldSkipDisabled(0)).toBe(true);
  });

  it("1（行存在且启用）→ 照常跑", () => {
    expect(shouldSkipDisabled(1)).toBe(false);
  });

  it("缺行 / NULL（默认启用）→ 照常跑（保持原行为）", () => {
    expect(shouldSkipDisabled(null)).toBe(false);
    expect(shouldSkipDisabled(undefined)).toBe(false);
  });
});

describe("D16 私有配额运行期闸门（shouldSkipPrivateQuota）", () => {
  it("私有仓库超过计划上限 → 跳过", () => {
    expect(shouldSkipPrivateQuota(true, true, 4, 3)).toBe(true);
  });

  it("正好达到上限 → 放行（cap = 3 允许第 1..3 个）", () => {
    expect(shouldSkipPrivateQuota(true, true, 3, 3)).toBe(false);
    expect(shouldSkipPrivateQuota(true, true, 1, 3)).toBe(false);
  });

  it("免费档 cap = 0：任何私有仓库都超限", () => {
    expect(shouldSkipPrivateQuota(true, true, 1, 0)).toBe(true);
  });

  it("计费关闭（self-host）→ run 期不拦（env 上限只在开关时刻生效）", () => {
    expect(shouldSkipPrivateQuota(true, false, 99, 0)).toBe(false);
  });

  it("公共仓库不受私有配额约束", () => {
    expect(shouldSkipPrivateQuota(false, true, 99, 0)).toBe(false);
  });
});

describe("扫描判定（§7.3：源缓存 / 负向缓存 / 自己的产物）", () => {
  const row = (over: Partial<CachedRow> = {}): CachedRow => ({
    path: "img/a.png",
    source_hash: "orig-a",
    result_hash: "opt-a",
    source_size: 4096,
    result_size: 1024,
    ...over,
  });

  it("没有任何缓存行、也不是产物 → 交给 optimize-batch", () => {
    expect(classifyScanEntry("blob-a", undefined, undefined)).toEqual({
      kind: "pending",
    });
  });

  it("源 sha 命中正向行 → 重放（带统计）", () => {
    const hit = row();
    expect(classifyScanEntry("orig-a", hit, undefined)).toEqual({
      kind: "replay",
      row: hit,
    });
  });

  it("源 sha 命中负向行 → 跳过（确定性 not_smaller）", () => {
    expect(
      classifyScanEntry(
        "orig-a",
        row({ result_hash: null, result_size: null }),
        undefined,
      ),
    ).toEqual({ kind: "negative" });
  });

  it("合并后：base 的 sha 就是我们的产物 → own_artifact（不重压、不开 PR）", () => {
    // 缓存里没有 (path, 产物 sha) 这行 —— 这正是每次合并后重压全仓的来源。
    expect(classifyScanEntry("opt-a", undefined, new Set(["opt-a"]))).toEqual({
      kind: "own_artifact",
    });
  });

  it("产物集合按 path 隔离：别的文件同内容不算", () => {
    expect(classifyScanEntry("opt-b", undefined, new Set(["opt-a"]))).toEqual({
      kind: "pending",
    });
  });

  it("源行优先：源 sha 命中时不会被产物判定吞掉", () => {
    // 用户把文件还原成原图 → 仍是重放，不是 own_artifact。
    expect(
      classifyScanEntry("orig-a", row(), new Set(["opt-a"])),
    ).toMatchObject({ kind: "replay" });
  });
});

describe("scan-tree 接线（§7.3 / §14.11）", () => {
  const workflow = readFileSync("src/workflow/optimize-run.ts", "utf8");

  it("扫描用 classifyScanEntry 判定，并建立自己的产物集合", () => {
    const scanAt = workflow.indexOf('"scan-tree"');
    const commitAt = workflow.indexOf('"commit"');
    expect(scanAt).toBeGreaterThan(-1);
    const scan = workflow.slice(scanAt, commitAt);
    expect(scan).toContain("classifyScanEntry(");
    expect(scan).toContain("ownArtifacts");
  });
});

describe("mapLimit（commit 步重放取 blob 的并发闸门）", () => {
  it("结果保持输入顺序（完成顺序无关）", async () => {
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      await new Promise((resolve) => setTimeout(resolve, (6 - n) * 4));
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10]);
  });

  it("同时进行的调用不超过 limit", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapLimit(
      Array.from({ length: 20 }, (_, i) => i),
      3,
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return null;
      },
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  it("任意一个失败 → 整体失败（不吞错）", async () => {
    await expect(
      mapLimit([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      }),
    ).rejects.toThrow("boom");
  });

  it("非法并发度直接拒绝", async () => {
    await expect(mapLimit([1], 0, async () => 1)).rejects.toThrow(RangeError);
  });
});

describe("交付通道选择（§14.14 / §14.19：GraphQL 安全区 vs REST blob 通道）", () => {
  it("切片预算 = GraphQL 产物上限 20MB（§14.20：源字节是产物的安全上界）", () => {
    // 产物 < 源 ⇒ 20MB 源预算永远不会产出 >20MB 的片；两个常量必须同值。
    expect(MAX_PR_TOTAL_BYTES).toBe(GRAPHQL_PRODUCT_CEILING);
    expect(GRAPHQL_PRODUCT_CEILING).toBe(20 * 1024 * 1024);
  });

  it("在 GraphQL 上限内 → graphql（保留 Verified 徽章）", () => {
    expect(deliveryRoute(10, 5 * 1024 * 1024)).toBe("graphql");
    expect(deliveryRoute(500, 10 * 1024 * 1024)).toBe("graphql");
    // §14.19：单文件超切片预算、但仍在 GitHub 能力内 → 仍然是 graphql
    expect(deliveryRoute(1, 10 * 1024 * 1024 + 1)).toBe("graphql");
    expect(deliveryRoute(2, 16.6 * 1024 * 1024)).toBe("graphql");
    expect(deliveryRoute(1, GRAPHQL_PRODUCT_CEILING)).toBe("graphql");
  });

  it("超产物上限 → rest（极端大图才降级）", () => {
    expect(deliveryRoute(1, GRAPHQL_PRODUCT_CEILING + 1)).toBe("rest");
    expect(deliveryRoute(1, 30 * 1024 * 1024)).toBe("rest");
  });

  it("超张数上限 → rest（极端：单片 >500 个文件）", () => {
    expect(deliveryRoute(501, 1024)).toBe("rest");
  });
});

describe("GraphQL 提交失败可否降级 REST（§14.19 fail-open）", () => {
  it("通道问题：5xx / 边缘 499 / 413 / 限速 → 可降级", () => {
    expect(recoverableCommitFailure(500)).toBe(true);
    expect(recoverableCommitFailure(502)).toBe(true);
    expect(recoverableCommitFailure(504)).toBe(true);
    expect(recoverableCommitFailure(499)).toBe(true);
    expect(recoverableCommitFailure(413)).toBe(true);
    expect(recoverableCommitFailure(429)).toBe(true);
    // GitHub 的 payload 溢出走 GraphQL errors，被包成 502 + 原文
    expect(
      recoverableCommitFailure(
        502,
        "GraphQL createCommitOnBranch failed: The request payload cannot be larger than 45MB",
      ),
    ).toBe(true);
  });

  it("语义错误：换通道也不会变好 → 不降级", () => {
    expect(recoverableCommitFailure(401)).toBe(false);
    expect(recoverableCommitFailure(403)).toBe(false);
    expect(recoverableCommitFailure(404)).toBe(false);
    expect(recoverableCommitFailure(422)).toBe(false);
  });
});

describe("跳过结论是否入库（§7.3：不缓存就会每轮重试）", () => {
  it("确定性结论：not_smaller / decode_failed → 缓存", () => {
    expect(isDefinitiveSkip("not_smaller")).toBe(true);
    expect(isDefinitiveSkip("decode_failed")).toBe(true);
  });

  it("容器说压不动（too_large + error:not_smaller）→ 也要缓存", () => {
    expect(isDefinitiveSkip("too_large", "error:not_smaller")).toBe(true);
  });

  it("产物超过签名上限（§14.23）→ 确定性结论，必须缓存", () => {
    expect(isDefinitiveSkip("product_too_large")).toBe(true);
  });

  it("容器故障 / 未配置 → 不缓存（下一轮重试）", () => {
    expect(isDefinitiveSkip("too_large")).toBe(false);
    expect(isDefinitiveSkip("too_large", "error:no_binding")).toBe(false);
    expect(isDefinitiveSkip("too_large", "error:http_502")).toBe(false);
    expect(isDefinitiveSkip("too_large", "mozjpeg")).toBe(false);
  });

  it("unsupported 不缓存（格式支持会演进）", () => {
    expect(isDefinitiveSkip("unsupported")).toBe(false);
  });
});

describe("buildSkipSummary（§2.2 D20：PR body「未优化」披露口径）", () => {
  const skip = (
    path: string,
    reason: "too_large" | "out_of_memory" | "decode_failed" | "not_smaller",
    sizeBytes = 1024,
  ) => ({ path, reason, sizeBytes });

  it("没有任何跳过 → null（正文与上游模板逐字一致）", () => {
    expect(buildSkipSummary([])).toBeNull();
  });

  it("not_smaller 只计数，异常项逐条", () => {
    const summary = buildSkipSummary(
      [
        skip("a.png", "not_smaller"),
        skip("b.jpg", "too_large", 15 * 1024 * 1024),
        skip("c.jpg", "out_of_memory", 7_300_000),
        skip("d.gif", "decode_failed"),
      ],
      { noGain: 3, deferred: 2, beyondScanCap: 1 },
    );
    expect(summary).not.toBeNull();
    expect(summary!.entries.map((e) => e.path)).toEqual([
      "b.jpg",
      "c.jpg",
      "d.gif",
    ]);
    expect(summary!.noGain).toBe(4); // 本轮 1 张 + 历史负向 3 张
    expect(summary!.deferred).toBe(2);
    expect(summary!.beyondScanCap).toBe(1);
    expect(summary!.omitted).toBe(0);
  });

  it("异常项超过上限只留前 N 条 + omitted 计数", () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      skip(`big-${i}.jpg`, "too_large"),
    );
    const summary = buildSkipSummary(many, { limit: 50 });
    expect(summary!.entries).toHaveLength(50);
    expect(summary!.omitted).toBe(10);
    expect(summary!.entries[0].path).toBe("big-0.jpg");
  });

  it("只有计数类信息也会生成（不丢 not_smaller / 延后 / 截断）", () => {
    expect(buildSkipSummary([], { noGain: 0, deferred: 5 })).toEqual({
      entries: [],
      omitted: 0,
      noGain: 0,
      deferred: 5,
      beyondScanCap: 0,
    });
    expect(buildSkipSummary([], { beyondScanCap: 20 })).not.toBeNull();
  });

  it("拒绝非法上限", () => {
    expect(() => buildSkipSummary([], { limit: -1 })).toThrow(RangeError);
    expect(() => buildSkipSummary([], { limit: 1.5 })).toThrow(RangeError);
  });
});
