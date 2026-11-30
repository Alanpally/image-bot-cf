/**
 * Workflow 纯函数（DESIGN.md §5.3 / §2.3 / §2.2）。
 *
 * 这里只放**无副作用、可单测**的编排辅助逻辑：分块、阈值门、repo 拆分、
 * KB 换算、PR 统计组装。任何 I/O（D1 / R2 / GitHub）都留在 optimize-run.ts。
 */

import type {
  DeliverySkipReason,
  ImageStat,
  SkipReason,
  SkippedImageInfo,
  SkipSummary,
} from "../types";
import { MAX_CONTAINER_INPUT_BYTES } from "../container/limits";
import { DEFAULT_MAX_FILES_PER_PR } from "../config/imgbotconfig";
import { formatN2, formatPercent } from "../ux/templates";

/** §5.3：`optimize-batch-{chunk}` 的块大小上限（同时受 80/min 内容写入限速约束，§4.2）。 */
export const BATCH_SIZE = 10;

/**
 * PR 负载预算（§4.3）：单 PR 的图片数上限。
 *
 * `createCommitOnBranch` 的 additions 在 GraphQL 里一次提交，超过这个量级后
 * 请求体/解析都进入危险区（实测良好区间），宁可显式失败也不静默 OOM。
 */
export const MAX_PR_IMAGES = 500;

/**
 * 单片**产物**字节还能走 GraphQL 通道的上限（§14.19 实测重定）。
 *
 * 三个数字来自 2026-11-29 的探针（Worker 发送端，不是本机）：
 * - GitHub 硬上限：**45MB payload**（40MB 源 → 55.9MB body，原文
 *   `The request payload cannot be larger than 45MB`）；
 * - 31MB body（22MB 图）实测 200 + `verified: true`；42MB body 返回 504（服务端超时区）；
 * - 本机测到的 499 是**上行超过 ~10s** 被边缘掐断（1.3MB body @110KB/s 即 499），与体积无关。
 *
 * 取 20MB 产物（body ≈ 26.7MB）：距 45MB 有 40% 余量、避开 42MB 的 504 区；同时 128MB
 * 内存墙下 peak ≈ 3× body ≈ 80MB（base64 + JSON string + UTF-8 编码）。
 * 超这个上限才降级到 REST（无 GitHub 签名 → 无 Verified 徽章）。
 */
export const GRAPHQL_PRODUCT_CEILING = 20 * 1024 * 1024;

/**
 * PR 负载预算（§4.3）：单 PR 的**原始文件字节**上限（additions 含重放）。
 *
 * = {@link GRAPHQL_PRODUCT_CEILING}（§14.20）。这是**切片预算**（决定一个 PR 装多少文件），
 * 之所以可以取到产物上限：契约是"严格变小才替换"，**产物 < 源**恒成立，所以 20MB 源预算
 * ⇒ 单片产物之和 ≤ 20MB ⇒ 永远落在 GraphQL 安全区，不会因为"装得多"被降级到 REST。
 * 以前是 10MB（§14.13 的旧产物预算）；实测照片产物/源 ≈ 0.85，10MB 源预算把 20MB 的
 * GraphQL 余量浪费了 15%，直接表现为"壁纸仓 1 张/PR、~14 轮"（§14.20）。
 */
export const MAX_PR_TOTAL_BYTES = GRAPHQL_PRODUCT_CEILING;

/**
 * GraphQL 提交失败能否**降级到 REST** 而不是判死整轮（§14.19）。
 *
 * 只放过"通道问题"（payload 超限 / 边缘中断 / 服务端 5xx / 限速），语义错误
 * （401/403/404/422）照旧抛出——它们换条通道也不会变好。
 */
export function recoverableCommitFailure(
  status: number,
  message = "",
): boolean {
  if (status >= 500) return true;
  if (status === 408 || status === 413 || status === 429 || status === 499) {
    return true;
  }
  return /payload|too large|timeout|timed out|error code: 11\d\d/i.test(
    message,
  );
}

/** §2.2 PR 明细表总计行的名字（原版 `*Total` 解析后 `name` = `Total`）。 */
export const TOTAL_STAT_NAME = "Total";

/**
 * 按固定大小分块（保持原顺序；最后一块可短）。
 *
 * 用于把 scan-tree 的候选清单切成 `optimize-batch-0..n`，块大小 ≤10 图
 * （§5.3：每块 ≤10 次 blob 写入，规避 80/min 次级限速）。
 */
export function chunk<T>(
  entries: readonly T[],
  size: number = BATCH_SIZE,
): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`chunk size must be a positive integer, got ${size}`);
  }
  const out: T[][] = [];
  for (let i = 0; i < entries.length; i += size) {
    out.push(entries.slice(i, i + size));
  }
  return out;
}

/**
 * `optimize-*` 步骤的**源字节**预算（§6.2 内存墙，§14.16）。
 *
 * OOM 在 workerd 里不是可捕获异常：进程被直接杀掉，块内 `try/catch` 一行都跑不到，
 * 于是整个批次的中间结果一起丢（§14.13 实测：4 张 2.56MP / 7.3MB 高熵 PNG 打满 128MB）。
 * 按源字节切块把"一个步骤最多扛几张"压到 ~2 张 4MB 图；真正的兜底是编排层的
 * 单图重跑步骤（`optimize-image-*`）。
 */
export const OPTIMIZE_UNIT_SOURCE_BYTES = 8 * 1024 * 1024;

/**
 * 切 `optimize-*` 单元：同时受**张数**（`maxFiles`，默认 `BATCH_SIZE`）与
 * **源字节**（`maxSourceBytes`，默认 `OPTIMIZE_UNIT_SOURCE_BYTES`）约束，谁先到谁收口。
 *
 * 单张就超预算的图**独占一个单元**（不丢文件、不死循环），它的 OOM 只会影响自己。
 * 顺序保持输入顺序（块序即步骤序号，重放语义依赖确定性）。
 */
export function planOptimizeUnits<T extends { size: number }>(
  entries: readonly T[],
  options: { maxFiles?: number; maxSourceBytes?: number } = {},
): T[][] {
  const maxFiles = options.maxFiles ?? BATCH_SIZE;
  const maxSourceBytes = options.maxSourceBytes ?? OPTIMIZE_UNIT_SOURCE_BYTES;
  if (!Number.isInteger(maxFiles) || maxFiles < 1) {
    throw new RangeError(
      `maxFiles must be a positive integer, got ${maxFiles}`,
    );
  }
  if (!(maxSourceBytes > 0)) {
    throw new RangeError(
      `maxSourceBytes must be a positive number, got ${maxSourceBytes}`,
    );
  }

  const units: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const full =
      current.length > 0 &&
      (current.length >= maxFiles || bytes + entry.size > maxSourceBytes);
    if (full) {
      units.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += entry.size;
  }
  if (current.length > 0) units.push(current);
  return units;
}

/**
 * 单个 `optimize-*` 步骤的**累计估算解码内存**预算（§14.16）。
 *
 * 与单图守卫的 `MAX_INLINE_DECODE_BYTES`（96MB）同量级，但口径是**一步之内的累计**：
 * 源字节只是解码内存的代理（10 张 800KB 的 8MP 扁平 PNG 合计 8MB 源，解码却可达
 * 260MB+），所以按 {@link estimateImageDecodeBytes} 累加收口。超出的图不丢、也不改
 * 切块规则，交给后续步骤继续跑。
 */
export const OPTIMIZE_STEP_DECODE_BUDGET = 96 * 1024 * 1024;

/**
 * 按**估算解码内存**把一批条目切成"本步能扛的 head"与"留到后续步骤的 leftovers"。
 *
 * 契约（顺序即契约）：
 *   1. 按输入顺序累加估算；
 *   2. 累加后会超过 `budget` 的那张**及其后所有条目**进入 `leftovers`（不重排、
 *      不跨组挑，避免同样输入重放时步骤序列漂移）；
 *   3. `null` 估算（拿不到文件头 / 不认识的格式）按**满额**计 → 该图独占一步。
 *      按 0 计会把它当"免费"，正是真仓 `optimize-batch-24` 仍 OOM 的形态；
 *   4. 第一张就超预算 → `head` 为空、`leftovers` 为全部——由调用方让它独占一步，
 *      再交给单图兜底逻辑；
 *   5. `estimates` 长度与 `entries` 不一致 → `RangeError`（调用方 bug，不能静默丢条目）。
 */
export function splitByDecodeBudget<T extends { path: string }>(
  entries: readonly T[],
  estimates: readonly (number | null)[],
  budget: number = OPTIMIZE_STEP_DECODE_BUDGET,
): { head: T[]; leftovers: T[] } {
  if (estimates.length !== entries.length) {
    throw new RangeError(
      `estimates length (${estimates.length}) must match entries length (${entries.length})`,
    );
  }
  const head: T[] = [];
  const leftovers: T[] = [];
  let used = 0;
  for (let i = 0; i < entries.length; i += 1) {
    // 估算未知（读不到头部 / 不认识的格式）按**满额**计，让它独占一步：
    // 按 0 计会把一批"看起来免费"的图放进同一步，正是真仓 `optimize-batch-24`
    // 仍然 OOM 的形态（2026-12-01 验收）。宁慢不炸。
    const estimate = estimates[i] ?? budget;
    if (leftovers.length > 0 || used + estimate > budget) {
      leftovers.push(entries[i]);
      continue;
    }
    head.push(entries[i]);
    used += estimate;
  }
  return { head, leftovers };
}

/**
 * 步骤失败是不是 128MB 内存墙（§14.16）。
 *
 * 平台只给出错误文本（workerd 杀进程后没有结构化 code 可用），所以做保守匹配：
 * 认不出来的一律按普通错误处理（原样抛，run 失败），绝不把未知故障当成"这张图跳过"。
 */
export function isMemoryLimitError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err ?? "");
  return /exceeded memory limit|out of memory|memory limit exceeded/i.test(
    message,
  );
}

/**
 * §2.1 / §2.3 阈值门：总节省 ≥ `minKBReduced` 才开 PR；`minKBReduced <= 0` 表示无阈值。
 *
 * 语义照抄原版 `Threshold.cs`（`<=0` 恒过），NaN 同样按"无阈值"处理，
 * 与 `parseImgbotConfig`（只接受有限数）保持一致。
 */
export function thresholdGate(
  minKBReduced: number,
  totalKbSaved: number,
): boolean {
  if (!(minKBReduced > 0)) return true;
  return totalKbSaved >= minKBReduced;
}

/**
 * `owner/name` → `{ owner, repo }`。
 *
 * 仓库全名固定两段：缺斜杠、空段或多段都视为描述符损坏（抛出，让 run 记 failed）。
 */
export function splitOwnerRepo(repo: string): { owner: string; repo: string } {
  const trimmed = repo.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(
      `invalid repo full name (expected "owner/name"): ${JSON.stringify(repo)}`,
    );
  }
  const owner = trimmed.slice(0, slash);
  const name = trimmed.slice(slash + 1);
  if (name.includes("/")) {
    throw new Error(
      `invalid repo full name (expected "owner/name"): ${JSON.stringify(repo)}`,
    );
  }
  return { owner, repo: name };
}

/** §2.2：单位是 **KB = bytes / 1024 的 double**（不是 1000，也不是整数）。 */
export function bytesToKb(bytes: number): number {
  return bytes / 1024;
}

/** 参与统计的已优化图片（`optimize-batch-{i}` 的产出，Workflow 步间传递）。 */
export interface OptimizedImage {
  path: string;
  /** 源 blob sha（image_cache 主键的一部分；commit 成功后回填缓存用）。 */
  sourceSha: string;
  /** 优化结果内容指纹（sha256-hex；commit 成功后以真实 blob sha 覆盖入缓存）。 */
  resultHash: string;
  beforeBytes: number;
  afterBytes: number;
  beforeKb: number;
  afterKb: number;
}

/** `buildImageStats` 的最小输入（只要路径与 KB 尺寸）。 */
export type ImageStatInput = Pick<
  OptimizedImage,
  "path" | "beforeKb" | "afterKb"
>;

/**
 * 组装 `createPrBody` 需要的 `ImageStat[]`（§2.2）。
 *
 * 约定（与原版 `Stats.ParseStats` 对 commit message 的回读结果**逐字等价**）：
 * - 单图：只返回该图一行，**没有** Total 行（模板同样走单图特例）
 * - 多图：`[0]` 是 `*Total` 汇总，`[1..]` 是逐图行
 * - `before` / `after` 保留 `kb` 后缀且用 `N2` 格式化（千分位），如 `1,234.56kb`
 * - `percent` 与原版一致，取 `0.##` 格式化后的数值（再交给模板 `formatN2`）
 */
export function buildImageStats(
  results: readonly ImageStatInput[],
): ImageStat[] {
  const toPercent = (beforeKb: number, afterKb: number): number => {
    if (!(beforeKb > 0)) return 0;
    return Number(formatPercent((1 - afterKb / beforeKb) * 100));
  };
  const toStat = (
    name: string,
    beforeKb: number,
    afterKb: number,
  ): ImageStat => ({
    name,
    before: `${formatN2(beforeKb)}kb`,
    after: `${formatN2(afterKb)}kb`,
    percent: toPercent(beforeKb, afterKb),
  });

  if (results.length === 0) return [];
  if (results.length === 1) {
    const only = results[0];
    return [toStat(only.path, only.beforeKb, only.afterKb)];
  }

  let totalBefore = 0;
  let totalAfter = 0;
  for (const result of results) {
    totalBefore += result.beforeKb;
    totalAfter += result.afterKb;
  }

  return [
    toStat(TOTAL_STAT_NAME, totalBefore, totalAfter),
    ...results.map((result) =>
      toStat(result.path, result.beforeKb, result.afterKb),
    ),
  ];
}

/** 汇总已优化图片的字节数（D1 `bytes_before` / `bytes_after`）。 */
export function sumSizes(
  results: readonly Pick<OptimizedImage, "beforeBytes" | "afterBytes">[],
): { beforeBytes: number; afterBytes: number; savedKb: number } {
  let beforeBytes = 0;
  let afterBytes = 0;
  for (const result of results) {
    beforeBytes += result.beforeBytes;
    afterBytes += result.afterBytes;
  }
  return {
    beforeBytes,
    afterBytes,
    savedKb: bytesToKb(beforeBytes - afterBytes),
  };
}

/** 优化结果的内容指纹（§7.3 result_hash 语义）。 */
/**
 * 暂存分支名按 run 唯一（P1 修复）：D5 的"commit 先落暂存分支、再一次性 force 落
 * imgbot"若共享 ref，并发 run（锁租约到期等极端情形）会互踩重建。格式：
 * `heads/imgbot-staging-<runId>`，commit 步用完即删。
 */
export function stagingRefForRun(runId: string): string {
  return `heads/imgbot-staging-${runId}`;
}

/**
 * P1（TOCTOU）人类改动守卫的落地前复核：守卫时刻的 tip 快照与 force 落地前
 * 实测不一致（含分支出现/消失）→ 视为人类改动，中止而不覆盖。
 */
export function tipViolatesGuard(
  guardTipSha: string | null,
  currentTipSha: string | null,
): boolean {
  return guardTipSha !== currentTipSha;
}

/**
 * R9（2026-11-28）：base 是否已过期。
 *
 * push 事件的 `base_sha` 来自 payload（`after`）。GitHub 手动 Redeliver 旧事件、或乱序
 * 投递会让它落后于默认分支当前 head；此时若照常提交，`imgbot` 分支会建在旧树上，PR
 * 相对新 master 就是一次**回滚**。宁可跳过，交给后到的事件或定时任务。
 *
 * 两个 sha 都已知且不相等才算过期；null/空 = 无法判定，不拦截（保守放行）。
 */
export function isStaleBase(
  baseSha: string | null | undefined,
  headSha: string | null | undefined,
): boolean {
  return Boolean(baseSha) && Boolean(headSha) && baseSha !== headSha;
}

/**
 * 超大图兜底闸门（§6.3）：字节数 ≤40MB 才值得送容器。
 *
 * dispatch 的 15MB 守卫只说明"WASM 跑不动"，不代表"容器能跑"：40MB 是容器侧的硬上限
 * （`container/server.mjs` 的请求体上限与解码上限）。超过就直接按 `too_large` 跳过，
 * 免得白付一次 base64 膨胀 + 容器内存峰值。
 */
export function withinContainerInputCap(
  byteSize: number,
  maxBytes: number = MAX_CONTAINER_INPUT_BYTES,
): boolean {
  return byteSize <= maxBytes;
}

/**
 * 并发受限的 `map`（保持输入顺序，任一失败即整体失败）。
 *
 * 用于 `commit` 步的重放取 blob：每张一次 GitHub 请求，串行会把步骤撑过超时
 * （真实仓库 640 条重放 = 300s 超时，实测）。并发度由调用方按内存预算选。
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `mapLimit limit must be a positive integer, got ${limit}`,
    );
  }
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        out[index] = await fn(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

/**
 * 单片交付路径（§14.14 / §14.19）：
 * - `graphql`：`createCommitOnBranch` —— GitHub 自动 PGP 签名，PR 带 Verified 徽章（R1）；
 * - `rest`：`createBlob` + `createTreeWithShas` + `createCommit` —— 请求体里只有 blob sha，
 *   内容单独上传，因此不受 GraphQL payload 限制；代价是该 commit 没有 GitHub 签名
 *   （无 Verified 徽章），只留给"产物 > {@link GRAPHQL_PRODUCT_CEILING}"或 GraphQL 通道
 *   反复失败的极端兜底。
 */
export type DeliveryRoute = "graphql" | "rest";

/** 按单片载荷选交付路径：能进 GraphQL 安全区就走它，否则走 REST。 */
export function deliveryRoute(
  imageCount: number,
  totalBytes: number,
  maxCount: number = MAX_PR_IMAGES,
  maxBytes: number = GRAPHQL_PRODUCT_CEILING,
): DeliveryRoute {
  return withinPrBudget(imageCount, totalBytes, maxCount, maxBytes)
    ? "graphql"
    : "rest";
}

/**
 * PR 负载预算（§4.3）：图片数与原始字节同时 ≤ 上限才算通过（边界值算通过）。
 *
 * 在**读取任何 staged blob 之前**预检，超限就让 run 显式失败——巨型 payload 一旦开始
 * 组装，OOM 会在 step 里炸掉，既不可重试也看不到原因。
 */
export function withinPrBudget(
  imageCount: number,
  totalBytes: number,
  maxCount: number = MAX_PR_IMAGES,
  maxBytes: number = MAX_PR_TOTAL_BYTES,
): boolean {
  return imageCount <= maxCount && totalBytes <= maxBytes;
}

/**
 * PR 载荷超限的 `runs.error` 文案（D12③）。
 *
 * 数字必须进文案：用户看到一个没有数量的“too large”只会来问，看不出该砍多少。
 * 单测钉住格式；实际收尾态是 `skipped_payload`（配置问题，不计 failed）。
 */
export function prPayloadOverflowNote(
  imageCount: number,
  totalBytes: number,
  maxCount: number = MAX_PR_IMAGES,
  maxBytes: number = MAX_PR_TOTAL_BYTES,
): string {
  return (
    `pr_payload_too_large: ${imageCount} images / ${totalBytes} bytes ` +
    `exceeds cap (${maxCount} / ${maxBytes}); ` +
    "narrow it with ignoredFiles or raise minKBReduced"
  );
}

/* -------------------------------------------------------------------------- */
/* §7.3 扫描判定                                                               */
/* -------------------------------------------------------------------------- */

/** `image_cache` 行（扫描判定只需要这几列）。 */
export interface CachedRow {
  path: string;
  source_hash: string;
  result_hash: string | null;
  source_size: number | null;
  result_size: number | null;
}

/** 正向行：三列齐全（`classifyScanEntry` 已校验，消费方不必再判空）。 */
export interface PositiveCachedRow extends CachedRow {
  result_hash: string;
  source_size: number;
  result_size: number;
}

/** 一条树条目在扫描后的归属。 */
export type ScanVerdict =
  /** 从没优化过 → 进 optimize-batch。 */
  | { kind: "pending" }
  /** 正向缓存命中：产物在某个 `imgbot*` tip 里，进重放。 */
  | { kind: "replay"; row: PositiveCachedRow }
  /** 负向缓存命中（`not_smaller` / `decode_failed`）：确定性结论，跳过。 */
  | { kind: "negative" }
  /**
   * base 里的内容**已经是我们自己的产物**（合并 PR 后的正常状态）：跳过。
   *
   * 缓存键是 `(path, source_hash)`，合并后被优化文件在 base 里的 blob sha 从没当过
   * source → 未命中 → 会被当成"没优化过"整套重压一遍；每轮还可能有几字节收益 →
   * 冒出一个"只改 1 张图"的 PR。这一判定把这种自产自销挡在入口。
   */
  | { kind: "own_artifact" };

/**
 * 判定一条树条目怎么处理（纯函数，`scan-tree` 步的唯一决策点）。
 *
 * 顺序即契约：
 * 1. `(path, source_hash)` 命中且 `result_hash` 齐全 → 重放；
 * 2. `(path, source_hash)` 命中且是负向行 → 跳过（确定性"不会更小"）；
 * 3. 没命中，但 `entrySha` 等于该 path 任一历史 `result_hash` → 自己的产物，跳过；
 * 4. 其余 → 交给 optimize-batch。
 */
export function classifyScanEntry(
  entrySha: string,
  sourceRow: CachedRow | undefined,
  ownArtifacts: ReadonlySet<string> | undefined,
): ScanVerdict {
  if (sourceRow) {
    if (
      sourceRow.result_hash !== null &&
      sourceRow.source_size !== null &&
      sourceRow.result_size !== null
    ) {
      return {
        kind: "replay",
        row: {
          ...sourceRow,
          result_hash: sourceRow.result_hash,
          source_size: sourceRow.source_size,
          result_size: sourceRow.result_size,
        },
      };
    }
    return { kind: "negative" };
  }
  if (ownArtifacts?.has(entrySha)) return { kind: "own_artifact" };
  return { kind: "pending" };
}

/* -------------------------------------------------------------------------- */
/* D18/D19：巨仓分批 PR 的切片                                                 */
/* -------------------------------------------------------------------------- */

/** 单 PR 正文的字符预算：给 GitHub 的 65,536 留约 8% 余量（§14.2）。 */
export const PR_BODY_CHAR_BUDGET = 60_000;

/** 明细表每行的固定开销（实测 ≈39 字符，见 tests/pr-body-size.test.ts）。 */
export const PR_ROW_OVERHEAD_CHARS = 40;

/** 正文里的非表格开销（标题、比例行、details 头尾、页脚）——保守估计。 */
export const PR_BODY_FIXED_CHARS = 400;

/** 单轮最多开几个 PR（成本护栏，配置不能突破）。 */
export const MAX_PR_SHARDS = 20;

/**
 * 单片的**源字节**预算（= 产物预算 {@link MAX_PR_TOTAL_BYTES} = {@link GRAPHQL_PRODUCT_CEILING}）。
 *
 * 为什么可以用源字节当闸门：契约是"严格变小才替换"（`dispatch` 只接受
 * `candidate.length < originalSize`），所以 **产物字节 < 源字节** 恒成立，源字节之和是
 * 产物之和的安全上界——按它切片永远不会在提交时才发现超预算。
 *
 * 为什么是 20MB 而不是更小：实测照片**产物/源 ≈ 0.85**（§14.20 的 D1 数据），
 * 按更小的源预算切等于按不到预算就把片收口，代价是 PR 数成倍增加（壁纸仓 10MB 时 1 张/PR）。
 * 注意 20MB 是**源**字节，产物最多 ~17MB，距 26.7MB body 仍有 §14.19 的余量。
 */
export const PR_SOURCE_BYTES_BUDGET = MAX_PR_TOTAL_BYTES;

/** 估算某组文件渲染出的 PR 正文字符数（只算明细表，用于切片预检）。 */
export function estimatePrBodyChars(paths: readonly string[]): number {
  return paths.reduce(
    (sum, path) => sum + path.length + PR_ROW_OVERHEAD_CHARS,
    PR_BODY_FIXED_CHARS,
  );
}

/** 切片输入的最小形状：路径 + 源字节（后者缺省按 0，兼容只关心张数的旧调用）。 */
export interface ShardItem {
  path: string;
  beforeBytes?: number;
}

export interface ShardOptions {
  /** 每片最大文件数（来自 `.imgbotconfig` 的 `maxFilesPerPr`，已夹到 [50,500]）。 */
  maxFilesPerPr?: number;
  /** 正文预算（默认 {@link PR_BODY_CHAR_BUDGET}）。 */
  bodyBudgetChars?: number;
  /** 片数硬顶（默认 {@link MAX_PR_SHARDS}）：超出部分**延后到下一轮**，不放大片。 */
  maxShards?: number;
  /** 每片源字节预算（默认 {@link PR_SOURCE_BYTES_BUDGET}）。 */
  maxBytesPerPr?: number;
}

/** D18：分片分支名。第 0 片沿用 `imgbot`（兼容契约），之后 `imgbot-2`、`imgbot-3`… */
export function shardBranch(index: number): string {
  return index === 0 ? "imgbot" : `imgbot-${index + 1}`;
}

/** 是否是我们的分片分支（`imgbot` 或 `imgbot-<n>`）。 */
export function isShardBranch(name: string): boolean {
  return /^imgbot(-\d+)?$/.test(name);
}

export interface ShardPlan<T> {
  /** 该片对应的分支名（`imgbot`、`imgbot-2`…）。 */
  branch: string;
  items: T[];
}

/** 切片 + 分配分支名（顺序即片号，路径序由 {@link shardForPullRequests} 保证）。 */
export function planPrShards<T extends ShardItem>(
  items: readonly T[],
  maxFilesPerPr: number,
  options: Omit<ShardOptions, "maxFilesPerPr"> = {},
): ShardPlan<T>[] {
  return shardForPullRequests(items, { ...options, maxFilesPerPr }).map(
    (items, index) => ({ branch: shardBranch(index), items }),
  );
}

/**
 * 把待提交的文件切成若干 PR 片（D18 / §14.12）。
 *
 * 规则（顺序即契约）：
 * 1. **先按路径字典序排序**——切片的稳定性依赖它，否则同一批文件会跨轮换片；
 * 2. 每片同时受三个上限约束，任一会被突破就收口：
 *    `maxFilesPerPr` 张、`maxBytesPerPr` 源字节、`bodyBudgetChars` 正文字符；
 * 3. 单片一张都装不下的例外（单张 > 字节预算）：**独占一片**，不丢文件、不死循环——
 *    提交时的预算检查仍会拦它（那时给出准确的超限文案）；
 * 4. 空输入 → `[]`（不开 PR）；单片能装下 → 单元素数组（与旧行为一致）。
 *
 * 注意：这里**不做片数硬顶**。硬顶改成"超出部分延后到下一轮"（见 {@link planWave}），
 * 因为把每片放大到 `ceil(n / maxShards)` 会直接突破字节预算——正是大图仓送不出去的原因。
 */
export function shardForPullRequests<T extends ShardItem>(
  items: readonly T[],
  options: ShardOptions = {},
): T[][] {
  if (items.length === 0) return [];

  const requested = Math.max(
    1,
    options.maxFilesPerPr ?? DEFAULT_MAX_FILES_PER_PR,
  );
  const budget = options.bodyBudgetChars ?? PR_BODY_CHAR_BUDGET;
  const byteBudget = options.maxBytesPerPr ?? PR_SOURCE_BYTES_BUDGET;

  const sorted = [...items].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const shards: T[][] = [];
  let current: T[] = [];
  let chars = PR_BODY_FIXED_CHARS;
  let bytes = 0;

  for (const item of sorted) {
    const cost = item.path.length + PR_ROW_OVERHEAD_CHARS;
    const size = item.beforeBytes ?? 0;
    const overCount = current.length + 1 > requested;
    const overChars = chars + cost > budget;
    const overBytes = bytes + size > byteBudget;
    if (current.length > 0 && (overCount || overChars || overBytes)) {
      shards.push(current);
      current = [];
      chars = PR_BODY_FIXED_CHARS;
      bytes = 0;
    }
    current.push(item);
    chars += cost;
    bytes += size;
  }
  if (current.length > 0) shards.push(current);
  return shards;
}

/** 只装新图的分片计划（§14.24 粘性分片：新图不参与重放所在片的竞争）。 */
export interface FreshShardPlan<T> {
  /** 本轮能交付的新图片（≤ `maxShards`）。 */
  shards: T[][];
  /** 因片位不足被延后到下一轮的新图张数。 */
  deferredFresh: number;
}

/**
 * 只把**新图**按 {@link shardForPullRequests} 的规则装片，最多 `maxShards` 片。
 *
 * 与 {@link planDeliverableWave} 的区别：重放不在这里占片位——它们固定留在产物所在的
 * 已有分支上（§14.24），所以新图只需要竞争"空闲片位"。
 */
export function planFreshShards<T extends ShardItem>(
  fresh: readonly T[],
  maxFilesPerPr: number,
  maxShards: number,
): FreshShardPlan<T> {
  const cap = Number.isFinite(maxShards)
    ? Math.max(0, Math.floor(maxShards))
    : 0;
  const all = shardForPullRequests(fresh, { maxFilesPerPr });
  const shards = all.slice(0, cap);
  const deferredFresh = all
    .slice(cap)
    .reduce((sum, shard) => sum + shard.length, 0);
  return { shards, deferredFresh };
}

/** 粘性分片的输入条目：重放必须带产物所在分支。 */
export interface StickyReplay extends ShardItem {
  branch: string;
}

/** 粘性分片：重放回到它产物所在的分支，新图独占空闲分支。 */
export interface StickyShard<T extends StickyReplay, F extends ShardItem> {
  branch: string;
  replays: T[];
  fresh: F[];
}

export interface StickyShardOptions<
  T extends StickyReplay,
  F extends ShardItem,
> {
  replays: readonly T[];
  fresh: readonly F[];
  maxFilesPerPr: number;
  /** 当前 open 的 `imgbot*` 分支名（内部排序，调用方顺序无关）。 */
  branchesInUse: readonly string[];
  maxShards: number;
}

/**
 * §14.24 粘性分片装配：**重放固定留在产物所在的分支，新图只进空闲分支**。
 *
 * 旧装配把"全部重放 + 新图"按路径序重排，新增几张图就会挪动几乎所有片的边界，
 * 让 `shardMatchesTip`（§14.18 整片跳过）失效、每轮全量重传。这里按分支分组：
 *   - 同一分支的重放合成一片（组内按 path 排序，组间按 branch 排序）；
 *   - 新图用 {@link planFreshShards} 竞争 `maxShards - branchesInUse.length` 个空闲片位，
 *     片名从 {@link shardBranch} 递增选取，并跳过已占用的名字。
 *
 * 无 I/O；`branchesInUse` 在内部排序，保证同一输入的确定性输出。
 */
export function assembleStickyShards<
  T extends StickyReplay,
  F extends ShardItem,
>(
  options: StickyShardOptions<T, F>,
): { shards: Array<StickyShard<T, F>>; deferredFresh: number } {
  const { replays, fresh, maxFilesPerPr, branchesInUse, maxShards } = options;
  const inUse = [...new Set(branchesInUse)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const groups = new Map<string, T[]>();
  for (const replay of replays) {
    const group = groups.get(replay.branch);
    if (group) group.push(replay);
    else groups.set(replay.branch, [replay]);
  }
  const replayShards: Array<StickyShard<T, F>> = [...groups.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((branch) => ({
      branch,
      replays: [...(groups.get(branch) ?? [])].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      ),
      fresh: [] as F[],
    }));

  const freeSlots = Math.max(0, maxShards - inUse.length);
  const freshPlan = planFreshShards(fresh, maxFilesPerPr, freeSlots);

  const used = new Set<string>([
    ...inUse,
    ...replayShards.map((shard) => shard.branch),
  ]);
  const freshShards: Array<StickyShard<T, F>> = [];
  let index = 0;
  for (const items of freshPlan.shards) {
    while (used.has(shardBranch(index))) index += 1;
    const branch = shardBranch(index);
    used.add(branch);
    index += 1;
    freshShards.push({ branch, replays: [], fresh: items });
  }

  return {
    shards: [...replayShards, ...freshShards],
    deferredFresh: freshPlan.deferredFresh,
  };
}

export interface WavePlan<T> {
  /** 本轮要做的片（≤ `maxShards`，分支名已分配）。 */
  shards: ShardPlan<T>[];
  /** 本轮不做的条目（按路径序，留到下一轮；**不要**在扫描阶段优化它们）。 */
  deferred: T[];
  /** 本轮不做的片数（诊断用）。 */
  deferredShards: number;
}

/** 交付波次里的一个条目：新图（`opt`）或已有产物的重放（`replay`）。 */
export interface WaveDeliverable {
  path: string;
  /** 切片口径的字节数：新图用源字节，重放用产物字节。 */
  beforeBytes?: number;
  kind: "opt" | "replay";
}

/**
 * §14.22：只挑出"本轮真的能交付"的新图——判据是**提交期那份计划本身**。
 *
 * 为什么不能只看扫描期的片序：重放属于已经开着的 PR，**超出片数上限也照样提交**；
 * 它们在提交期排的片会把扫描期选中的新图挤出 20 片（真仓 run `0373477b`：14 张新图
 * 只交付 6 张，8 张被 `trimShards` 丢掉）。所以这里直接把"全部重放 + 候选新图"按
 * 提交期同样的贪心规则打包，再从**尾部**丢掉新图，直到合片数 ≤ `maxShards`。
 *
 * 丢的是尾部新图：路径序稳定 ⇒ 每轮丢的是同一批邻居，不会来回抖动。
 * 重放全保留（丢它们是数据回退），所以重放本身就超上限时返回 0 张新图。
 */
export function planDeliverableWave<T extends WaveDeliverable>(
  items: readonly T[],
  maxFilesPerPr: number,
  maxShards: number = MAX_PR_SHARDS,
): {
  fresh: Extract<T, { kind: "opt" }>[];
  deferredFresh: number;
  deferredShards: number;
} {
  const all = [...items].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const candidates = all.filter(
    (item): item is Extract<T, { kind: "opt" }> => item.kind === "opt",
  );
  const dropped = new Set<string>();
  let chosen: Extract<T, { kind: "opt" }>[] = [];

  for (let guard = 0; guard <= candidates.length; guard += 1) {
    const list = all.filter(
      (item) => item.kind === "replay" || !dropped.has(item.path),
    );
    const shards = shardForPullRequests(list, { maxFilesPerPr });
    if (shards.length <= maxShards) {
      chosen = list.filter(
        (item): item is Extract<T, { kind: "opt" }> => item.kind === "opt",
      );
      break;
    }
    // 从最后一片开始丢新图；末片全是重放就往前找最近的一片新图。
    const victims = [...shards]
      .reverse()
      .find((shard) => shard.some((item) => item.kind === "opt"));
    if (!victims) break; // 只剩重放也不够：一张新图都不碰
    const fresh = victims.filter(
      (item): item is Extract<T, { kind: "opt" }> => item.kind === "opt",
    );
    for (const item of fresh) dropped.add(item.path);
  }

  // 诊断：整份计划里真正落在 cap 之后、且含新图的片数。
  const full = shardForPullRequests(all, { maxFilesPerPr });
  const deferredShards = full
    .slice(maxShards)
    .filter((shard) => shard.some((item) => item.kind === "opt")).length;

  return {
    fresh: chosen,
    deferredFresh: candidates.length - chosen.length,
    deferredShards,
  };
}

export function planWave<T extends ShardItem>(
  items: readonly T[],
  maxFilesPerPr: number,
  options: Omit<ShardOptions, "maxFilesPerPr"> = {},
): WavePlan<T> {
  const limit = Math.max(1, options.maxShards ?? MAX_PR_SHARDS);
  const all = planPrShards(items, maxFilesPerPr, options);
  const shards = all.slice(0, limit);
  const rest = all.slice(limit);
  return {
    shards,
    deferred: rest.flatMap((shard) => shard.items),
    deferredShards: rest.length,
  };
}

/**
 * 提交阶段的片数兜底（§14.12）：超出 `limit` 的尾部片按"可丢弃"逐片延后。
 *
 * `isDroppable` 用于保护重放：重放内容属于已经开着的 PR，不能因为片数超限就丢掉，
 * 所以遇到含不可丢弃条目的尾部片就停手（宁可多开一两片），返回的 `shards` 也可能仍 > limit。
 */
export function trimShards<T>(
  shards: readonly ShardPlan<T>[],
  limit: number,
  isDroppable: (item: T) => boolean,
): { shards: ShardPlan<T>[]; deferred: T[] } {
  const cut = Math.max(0, limit);
  const head = shards.slice(0, cut);
  const deferred: T[] = [];
  const keptFromTail: ShardPlan<T>[] = [];
  for (const shard of shards.slice(cut)) {
    // 只推迟"整个片都能重做"的片；含重放的片属于已开着的 PR，留着（宁可多开一片）。
    if (shard.items.every(isDroppable)) deferred.push(...shard.items);
    else keptFromTail.push(shard);
  }
  return { shards: [...head, ...keptFromTail], deferred };
}

/**
 * 是否把这次跳过写入负向缓存（"确定性不会再变小"）。
 *
 * 判据的核心是**这个结论还会不会变**：
 * - `not_smaller` / `decode_failed` / `product_too_large`：确定性结论，缓存（否则每轮重试，白烧 CPU）；
 * - `too_large` 且容器给出了 `error:not_smaller`：容器原生工具链也压不动 → 同样是确定性结论，
 *   必须缓存（真仓实测：8 张 UHD 图因此每轮被重新送去容器）；
 * - `too_large` 其它情况（容器未配置/超时/5xx）：环境相关，**不缓存**，下一轮重试；
 * - `unsupported`：格式支持会演进，不缓存。
 */
export function isDefinitiveSkip(
  reason: SkipReason | DeliverySkipReason,
  containerTool?: string,
): boolean {
  if (reason === "not_smaller" || reason === "decode_failed") return true;
  // §14.23：产物超过签名提交上限是确定性的（同一源 + 同一工具链 ⇒ 同一产物），
  // 不写负向缓存的话每轮都会重新压一遍再丢。
  if (reason === "product_too_large") return true;
  if (reason === "too_large") return containerTool === "error:not_smaller";
  return false;
}

/** §2.2 D20：PR body 里逐条披露的异常项上限（正文预算 60k 字符，只留摘要）。 */
export const MAX_SKIP_DETAILS = 50;

/**
 * 汇总本轮"没优化成"的结论，供 PR body 披露（§2.2 D20）。
 *
 * 口径：
 * - **异常项**（`too_large` / `out_of_memory` / `decode_failed` / `unsupported`）逐条列出，
 *   超过 `limit` 只留前 N 条 + `omitted` 计数；
 * - **`not_smaller`** 只计数（含 `image_cache` 里的历史负向结论）——大图仓动辄上千张，
 *   逐条列会撞正文预算，而且"压不动"不是缺陷；
 * - `deferred` / `beyondScanCap` 同样只计数：它们没被处理，但也不是失败。
 *
 * 全零返回 `null`（PR body 不出现折叠段，模板与上游逐字一致）。
 */
export function buildSkipSummary(
  entries: readonly SkippedImageInfo[],
  extras: {
    noGain?: number;
    deferred?: number;
    beyondScanCap?: number;
    limit?: number;
  } = {},
): SkipSummary | null {
  const limit = extras.limit ?? MAX_SKIP_DETAILS;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`limit must be a non-negative integer, got ${limit}`);
  }

  const notSmaller = entries.filter((e) => e.reason === "not_smaller").length;
  const exceptional = entries.filter((e) => e.reason !== "not_smaller");
  const noGain = (extras.noGain ?? 0) + notSmaller;
  const deferred = extras.deferred ?? 0;
  const beyondScanCap = extras.beyondScanCap ?? 0;

  if (
    exceptional.length === 0 &&
    noGain === 0 &&
    deferred === 0 &&
    beyondScanCap === 0
  ) {
    return null;
  }

  return {
    entries: exceptional.slice(0, limit),
    omitted: Math.max(0, exceptional.length - limit),
    noGain,
    deferred,
    beyondScanCap,
  };
}

/**
 * 重放丢失的静默回滚闸门（P1 架构评审发现）。
 *
 * 提交步从旧 `imgbot` tip 的树里取重放产物；该树被 GitHub 截断（§9-R10，`treeTruncated`）
 * 时，找不到 `oldSha` 的重放会被丢弃，而 base 里是原图 → PR 里这些文件会静默退回未优化版本。
 * 截断树对同一 base 快照是确定性的（重试无用），所以必须显式中止。
 *
 * 非截断树下的缺失只是陈旧缓存行，交给后续轮自愈（不中止）。
 */
export function shouldAbortForTruncatedReplays(
  treeTruncated: boolean,
  droppedReplays: number,
): boolean {
  return treeTruncated && droppedReplays > 0;
}

/**
 * 仪表盘开关的运行时语义（§10）：`repos.enabled = 0` 的仓库本轮直接收尾。
 * 缺行（`null`/`undefined`）= 默认启用，保持原有行为；只有显式 0 才跳过。
 */
export function shouldSkipDisabled(
  enabled: number | null | undefined,
): boolean {
  return enabled === 0;
}

/**
 * D16 运行期私有配额闸门：计费开启且仓库私有、已启用私有仓库数超过计划上限 → 本轮跳过。
 *
 * 边界：`count > cap` 才跳过（cap = 3 时允许第 1..3 个私有仓库）；
 * cap = 0（Marketplace 免费档）= 任何私有仓库都超限。
 * 计费关闭（self-host）时 env 上限只在仪表盘开关时刻生效，run 期不拦（旧行为）。
 */
export function shouldSkipPrivateQuota(
  isPrivate: boolean,
  billingOn: boolean,
  count: number,
  cap: number,
): boolean {
  return isPrivate && billingOn && count > cap;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** §2.2 模板消息 → GraphQL message 字段（headline + body）；重组后与原文一致。 */
export function splitCommitMessage(message: string): {
  headline: string;
  body: string;
} {
  const idx = message.indexOf("\n");
  if (idx < 0) return { headline: message, body: "" };
  return {
    headline: message.slice(0, idx),
    body: message.slice(idx + 1).replace(/^\n+|\n+$/g, ""),
  };
}

/* -------------------------------------------------------------------------- */
/* D18 P3：分片分支对账                                                        */
/* -------------------------------------------------------------------------- */

export interface ShardReconcilePlan {
  /** 本轮计划内、要保留的分支。 */
  keep: string[];
  /** 仓库里多出来的旧分片分支：关 PR + 删分支。 */
  remove: string[];
}

/**
 * 分片分支对账（D18 P3 · 方案 A）。
 *
 * 不去猜“刚才合并了哪一片”（squash 合并会把分支历史拍平，事件里也没有分支名），
 * 而是每轮拿仓库现状和本轮计划对一遍：
 *   - 计划内 → 保留；
 *   - 计划外 → 关 PR + 删分支（这一片已经没有内容了）。
 *
 * 幂等：事件丢失、用户手动关 PR、部署期间漏事件，下一轮都会收敛。
 * 只会处理 `imgbot` / `imgbot-<n>`，其它分支一律不碰。
 */
export function planShardReconcile(
  existing: readonly string[],
  planned: readonly string[],
): ShardReconcilePlan {
  const shardBranches = existing.filter(isShardBranch);
  return {
    keep: shardBranches.filter((branch) => planned.includes(branch)),
    remove: shardBranches.filter((branch) => !planned.includes(branch)),
  };
}
