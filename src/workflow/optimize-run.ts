/**
 * §5.3 `OptimizeRun` —— 单仓库一次运行的 Workflow 编排。
 *
 * 步骤（步名确定性，**勿用时间戳**，否则重放语义失效）：
 *   init-run → load-config → scan-tree → optimize-batch-{0..n} → commit → open-pr → cleanup
 *
 * 每步都会：① 更新 D1 `runs.state`（§5.1 状态机）② 调 DO `heartbeat` 续租（§5.4）。
 * 步返回值只传 R2 key + 统计（≤1MiB/步，§5.3 注记），图片字节永不进 step 结果。
 *
 * 失败语义：任一步耗尽重试 → `failed` + cleanup（删暂存 + 释锁）→ 原样抛出让 Workflow 记录。
 * `GithubApiError.retryable`（429 / 次级限速 / 5xx）原样抛，由步进重试退避消化（§4.2）。
 */

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";

import {
  compileIgnorePatterns,
  filterIgnoredPaths,
  parseImgbotConfig,
  defaultConfig,
} from "../config/imgbotconfig";
import { shouldSkipForSchedule } from "../ingress/scheduled-logic";
import {
  type InstallationTokenCache,
  getInstallationToken,
} from "../github/auth";
import {
  GITHUB_API_BASE,
  GITHUB_API_VERSION,
  GitDataClient,
  GithubApiError,
  normalizeRef,
  toGithubApiError,
  type CommitAddition,
  type CommitAuthor,
  type FetchLike,
} from "../github/gitdata";
import {
  WikiNotFoundError,
  cloneWiki,
  pushWikiChanges,
} from "../github/wiki-git";
import { createEventRecorder } from "../events";
import { createLog, timed, type Phase } from "../log";
import { optimizeViaContainer } from "../container/oversize-client";
import { MAX_CONTAINER_INPUT_BYTES } from "../container/limits";
import {
  estimateImageDecodeBytes,
  optimizeImage,
  validateContainerOutput,
} from "../optimize/dispatch";
import type {
  CodecSet,
  DeliverySkipReason,
  CompressionResult,
  Env,
  RepoConfig,
  RunDescriptor,
  RunState,
  SkipReason,
  SkipSummary,
  TreeBlob,
} from "../types";
import {
  createCommitMessage,
  createPrBody,
  createPrTitle,
  docsUrlFromBase,
  prTemplateSettings,
  renderSkipReportBody,
} from "../ux/templates";
import { getCodecSet } from "./codecs-boot";
import { checkPrivateQuota } from "./private-quota";
import { resolveReplays, scanShardTips, shardMatchesTip } from "./replay-plan";
import {
  REPORT_ISSUE_TITLE,
  buildReportFingerprint,
  decideReportAction,
  hasExceptionalSkips,
} from "./report";
import {
  GRAPHQL_PRODUCT_CEILING,
  MAX_PR_IMAGES,
  MAX_PR_SHARDS,
  assembleStickyShards,
  classifyScanEntry,
  sha256Hex,
  splitCommitMessage,
  buildImageStats,
  buildSkipSummary,
  bytesToKb,
  chunk,
  deliveryRoute,
  isDefinitiveSkip,
  isMemoryLimitError,
  isShardBranch,
  isStaleBase,
  mapLimit,
  planOptimizeUnits,
  splitByDecodeBudget,
  planFreshShards,
  recoverableCommitFailure,
  shardForPullRequests,
  trimShards,
  planPrShards,
  planShardReconcile,
  shouldAbortForTruncatedReplays,
  shouldSkipDisabled,
  splitOwnerRepo,
  stagingRefForRun,
  sumSizes,
  thresholdGate,
  tipViolatesGuard,
  withinContainerInputCap,
  withinPrBudget,
  type CachedRow,
  type OptimizedImage,
} from "./logic";

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

/** §2.1 / D5：唯一长驻分支名。 */
const IMGBOT_REF = "heads/imgbot";
/** bot 提交者身份（§2.1 人类改动守卫的比对基准；D6）。 */
const BOT_NAME = "image-bot-cf[bot]";
/** §2.2 D6：commit 作者用本 App 的 bot 身份（不是原版 ImgBotApp）。 */
const BOT_AUTHOR: CommitAuthor = {
  name: "image-bot-cf[bot]",
  email: "image-bot-cf[bot]@users.noreply.github.com",
};
/** §2.3 配置文件路径（仓库根）。 */
const CONFIG_PATH = ".imgbotconfig";
/** §1.1 P1 支持的图片扩展名（GIF 会在 dispatch 里归为 `unsupported`，P2 补 gifsicle）。 */
const IMAGE_PATH_PATTERN = /\.(png|jpe?g|gif|svg)$/i;
/** §5.3「步返回 ≤1MiB」：候选清单超此数量截断（分页多步属 P2）。 */
const MAX_SCAN_ENTRIES = 2000;
/** D1 `runs.error` 截断长度（避免把整页 HTML 写进库）。 */
const MAX_ERROR_LENGTH = 500;

/**
 * 重放 blob 的取用**在拼请求体时串行进行**（§14.25 流式提交）。
 *
 * 旧实现并发 8 一次性取齐：内存上界 = 8 × 单片产物上限（可能是 8 × 20MB），而且整片
 * base64 还要再翻三倍。改成懒加载后一次只持有一张，代价是 200 张重放/片从 ~5s 变 ~40s
 *（每步 10 分钟上限，够用）。要再快只能做"有界预取 + 边取边吐"，还没做。
 */

const STEP_CONFIG = {
  initRun: {
    retries: { limit: 3, delay: "30 seconds", backoff: "exponential" },
    timeout: "30 seconds",
  },
  loadConfig: {
    retries: { limit: 3, delay: "30 seconds", backoff: "exponential" },
    timeout: "1 minute",
  },
  scanTree: {
    retries: { limit: 3, delay: "1 minute", backoff: "exponential" },
    timeout: "5 minutes",
  },
  // §5.3：`optimize-batch` 的 `limits.cpu_ms: 300000` 由 workflow 绑定侧配置，
  // WorkflowStepConfig 无此字段；这里只表达重试/墙钟超时。
  optimizeBatch: {
    retries: { limit: 2, delay: "1 minute", backoff: "exponential" },
    timeout: "10 minutes",
  },
  // §14.16：整块失败后的单图兜底步骤。少一次重试（OOM 是确定性的，重试只是再杀一次
  // isolate），但仍保留一次给瞬态错误（GitHub 抖动 / R2 写失败）留余地。
  optimizeSingle: {
    retries: { limit: 1, delay: "30 seconds", backoff: "exponential" },
    timeout: "5 minutes",
  },
  // §2.2 D21：digest issue 上报。失败只记日志（见 report-skips 的 try/catch），
  // 这里的重试只覆盖 D1/网络抖动。
  report: {
    retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
    timeout: "1 minute",
  },
  commit: {
    retries: { limit: 3, delay: "1 minute", backoff: "exponential" },
    // 多片时这一步要为每片取重放 blob + 提交 + 回填缓存；5 分钟在 20 片规模下不够。
    timeout: "10 minutes",
  },
  // §14.25：单片投递独立成步（每片一个全新 isolate）。单片载荷 ≈ 3× base64 串，
  // 20 片挤在一个步骤里连建成会把 128MB 墙撞穿（真仓首试 39s 被杀）。
  commitShard: {
    // 真仓实测：单片偶发首试 OOM（同一步重试即过，§14.25），所以留比 `commit` 更多一次。
    retries: { limit: 4, delay: "30 seconds", backoff: "exponential" },
    timeout: "10 minutes",
  },
  openPr: {
    retries: { limit: 3, delay: "1 minute", backoff: "exponential" },
    timeout: "5 minutes",
  },
  cleanup: {
    retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
    timeout: "1 minute",
  },
} as const;

/* -------------------------------------------------------------------------- */
/* installation token 缓存（P1：isolate 内存）                                  */
/* -------------------------------------------------------------------------- */

/**
 * P1 用 isolate 内内存 Map 兜住同一 isolate 的多次取 token（同 run 的多个步大概率同 isolate）。
 * ⚠️ P2 换成 DO/KV 缓存（§4.1：「DO 内缓存并提前 5min 轮换」），跨 isolate 才真正省调用。
 */
const TOKEN_CACHE = new Map<string, { value: string; expiresAtMs: number }>();

const MEMORY_TOKEN_CACHE: InstallationTokenCache = {
  get(key: string): string | null {
    const hit = TOKEN_CACHE.get(key);
    if (!hit) return null;
    if (hit.expiresAtMs <= Date.now()) {
      TOKEN_CACHE.delete(key);
      return null;
    }
    return hit.value;
  },
  set(key: string, value: string, ttlSec: number): void {
    TOKEN_CACHE.set(key, { value, expiresAtMs: Date.now() + ttlSec * 1000 });
  },
};

/* -------------------------------------------------------------------------- */
/* step 结果形状（必须可结构化克隆）                                            */
/* -------------------------------------------------------------------------- */

interface LoadConfigResult {
  config: RepoConfig;
  baseRef: string;
  /** base 分支头 commit sha（commit 步的 `parentSha`）。 */
  baseSha: string;
  /** 根树 sha（`createTreeWithShas` 的 `base_tree`）。 */
  rootTreeSha: string;
  /** 仅图片扩展名条目（已按 §5.3 上限截断）。 */
  entries: TreeBlob[];
  /** §9-R10：GitHub 标记 tree 被截断（P2 退化为分目录递归）。 */
  treeTruncated: boolean;
  /** 超出 `MAX_SCAN_ENTRIES` 未被检查的张数（§2.2 D20 披露）。 */
  beyondScanCap: number;
}

/** 本轮不进入扫描的终态原因（load-config 判定，run() 映射成 `skipped_disabled`）。 */
type SkipSignalReason = "repo_disabled" | "private_quota_exceeded" | "schedule";

/**
 * load-config 结果用判别式返回：终态原因必须随 step 结果一起重放，
 * 不能放在闭包变量里（Workflow 恢复时 step 不会重跑）。
 */
type LoadConfigOutcome =
  | { kind: "loaded"; result: LoadConfigResult }
  | { kind: "skipped"; reason: SkipSignalReason };

/** §7.3 正向缓存的统计重放（PR body / commit message 的全量口径）。 */
interface ReplayStat {
  path: string;
  /** 源 blob sha（image_cache 主键的一部分）。 */
  sourceHash: string;
  /** 已提交产物的 blob sha（内容重放的查找键）。 */
  resultHash: string;
  beforeBytes: number;
  afterBytes: number;
  beforeKb: number;
  afterKb: number;
}

interface ScanResult {
  /** 每块 ≤`BATCH_SIZE` 图的候选清单；块序即 `optimize-batch-{i}` 的序号。 */
  batches: TreeBlob[][];
  /** 参与扫描的图片数（忽略规则过滤后）。 */
  imagesTotal: number;
  /** 跳过扫描的数量（缓存命中含正负向 + 已是自己的产物）。 */
  cachedSkipped: number;
  /** 正向缓存命中（已优化且已提交）的统计，进 commit/open-pr 的全量口径。 */
  replayed: ReplayStat[];
  /** base 里的内容已经是我们自己的产物（合并后）而跳过的数量（§7.3/§14.11）。 */
  ownArtifactsSkipped: number;
  /** image_cache 负向结论命中数（已判定"不会再变小"，§2.2 D20 计数）。 */
  negativeCached: number;
  /** 本轮不做、留到下一轮的图片数（§14.12 多轮交付）。 */
  deferred: number;
  /** 被推迟的片数（诊断用）。 */
  deferredShards: number;
  /**
   * 扫描时刻已存在的 `imgbot*` 分支名（§14.24 粘性分片的片位快照）。
   * 提交期用它分配新片，保证步骤重试时计划与首次一致。
   */
  branchesInUse: string[];
}

interface SkippedImage {
  path: string;
  reason: SkipReason | DeliverySkipReason;
  /** 兜底通道的诊断标签（如容器工具名/错误原因）。 */
  tool?: string;
  /** 源文件字节数（§2.2 D20：PR body 披露时渲染尺寸列）。 */
  sizeBytes?: number;
}

interface BatchResult {
  optimized: OptimizedImage[];
  skipped: SkippedImage[];
}

/**
 * 批次步骤的产出：除统计外还携带**因估算解码内存超预算**没跑的条目，
 * 由编排层插回队列作为后续步骤继续跑（不丢、不重排）。
 */
interface BatchStepResult extends BatchResult {
  leftovers: TreeBlob[];
}

/** wiki 通道（§2.3 compressWiki）的单步产出。 */
interface WikiPassOutcome {
  status: "committed" | "skipped_nochange" | "skipped_guard";
  imagesTotal: number;
  optimizedCount: number;
}

interface CommitResult {
  status:
    | "committed"
    | "skipped_nochange"
    | "skipped_threshold"
    /** R9：base 落后于默认分支 head（乱序/重投旧事件），拒绝提交。 */
    | "skipped_guard"
    /** 单 PR 载荷超预算（>500 图 / 单文件超 GraphQL 产物上限）：用户配置问题，不计 failed。 */
    | "skipped_payload"
    | "aborted"
    /** 显式失败（负载超预算 / 截断树丢重放）：已 `patchRun` failed，不再抛错重试。 */
    | "failed";
  commitSha?: string;
  /** D18：多片时每片的产出（单片时为空，沿用旧字段）。 */
  shards?: CommittedShard[];
  /** 本轮因片数硬顶被延后的**新优化**张数（§2.2 D20 披露为 deferred）。 */
  deferredFresh?: number;
  /** 临时诊断：分片/重放计数（出现在 Workflow 步骤输出里，不落库）。 */
  debug?: Record<string, number | string[]>;
}

/** D18：一片的提交结果。 */
interface CommittedShard {
  branch: string;
  commitSha: string;
  images: OptimizedImage[];
  replays: ReplayStat[];
}

/** 重放条目 + 解析结果（`resolveReplays` 挑中的 blob 与所在分支）。 */
type PlannedReplay = ReplayStat & { blobSha: string; branch: string };

/**
 * `commit` 步算出的「待投递分片」计划（§14.25）。
 *
 * 只包含逐片投递需要的字段：`commit-shard-{i}` 步骤在**独立 isolate**里跑，不再
 * 与本轮其他片共享堆——这是 20 片 × 单片 ~3× base64 串不再撞 128MB 墙的前提。
 */
interface PlannedShard {
  branch: string;
  images: OptimizedImage[];
  replays: PlannedReplay[];
  /**
   * 非空 = 该片内容（纯重放）与 tip 完全一致：不投递、不更新 ref、不回填缓存，
   * 只把 tip 的 commit 记进 `committedShards`（§14.18 B-4）。
   */
  unchangedCommitSha?: string | null;
}

/**
 * `commit` 步的产出：要么是终态（跳过/中止/单片旧路径已提交），
 * 要么是一份分片计划，交给外层逐片 `commit-shard-{i}` 投递。
 */
type CommitPlanOutcome =
  | CommitResult
  | {
      status: "sharded";
      shards: PlannedShard[];
      /** 对账依据：本轮计划里应该存在哪些分支（跳过的片也算）。 */
      branches: string[];
      /** 分片 commit 的基准（暂存分支从它 force 重建）。 */
      baseSha: string;
      /** 本轮因片数硬顶被延后的新优化张数。 */
      deferredFresh: number;
      debug: Record<string, number | string[]>;
    };

/** `commit-shard-{i}` 步骤的产出（只回元数据，不回字节）。 */
interface ShardDelivery {
  branch: string;
  commitSha: string;
  replays: ReplayStat[];
}

/* -------------------------------------------------------------------------- */
/* D1 / R2 辅助                                                                */
/* -------------------------------------------------------------------------- */

type RunPatch = {
  state?: RunState;
  base_sha?: string | null;
  commit_sha?: string | null;
  pr_number?: number | null;
  images_total?: number | null;
  images_optimized?: number | null;
  bytes_before?: number | null;
  bytes_after?: number | null;
  min_kb_reduced?: number | null;
  error?: string | null;
  finished_at?: string | null;
};

/** 更新 `runs` 行（列名来自类型化白名单，无字符串拼接注入面）。 */
async function patchRun(
  env: Env,
  runId: string,
  patch: RunPatch,
): Promise<void> {
  const entries = Object.entries(patch).filter(
    ([, value]) => value !== undefined,
  ) as [string, string | number | null][];
  if (entries.length === 0) return;

  const assignments = entries.map(([column]) => `${column} = ?`).join(", ");
  await env.DB.prepare(`UPDATE runs SET ${assignments} WHERE run_id = ?`)
    .bind(...entries.map(([, value]) => value), runId)
    .run();
}

/** §2.2 D21：每仓 digest issue 的 D1 指针（`repos` 行可能由别的路径创建，读用 first）。 */
const REPORT_STATE_SELECT =
  "SELECT report_issue_number, report_issue_state, report_fingerprint " +
  "FROM repos WHERE installation_id = ? AND name = ?";

interface ReportStateRow {
  report_issue_number: number | null;
  report_issue_state: string | null;
  report_fingerprint: string | null;
}

/** 写回 digest issue 指针（`repos` 行不存在时插一条最小行，别的列留 NULL/默认）。 */
async function saveReportState(
  env: Env,
  installationId: number,
  repo: string,
  state: {
    number: number | null;
    state: "open" | "closed" | "disabled";
    fingerprint: string | null;
  },
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO repos (installation_id, name, report_issue_number, report_issue_state, report_fingerprint) " +
      "VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(installation_id, name) DO UPDATE SET " +
      "report_issue_number = excluded.report_issue_number, " +
      "report_issue_state = excluded.report_issue_state, " +
      "report_fingerprint = excluded.report_fingerprint",
  )
    .bind(installationId, repo, state.number, state.state, state.fingerprint)
    .run();
}

const IMAGE_CACHE_UPSERT =
  "INSERT INTO image_cache " +
  "(installation_id, repo, path, source_hash, result_hash, source_size, result_size, optimized_at) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(installation_id, repo, path, source_hash) DO UPDATE SET " +
  "result_hash = excluded.result_hash, source_size = excluded.source_size, " +
  "result_size = excluded.result_size, optimized_at = excluded.optimized_at";

const PULL_UPSERT =
  "INSERT INTO pulls (installation_id, repo, pr_number, branch, head_sha, state, opened_at, " +
  "bytes_before, bytes_after, images) " +
  "VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?) " +
  "ON CONFLICT(installation_id, repo, pr_number) DO UPDATE SET " +
  "branch = excluded.branch, head_sha = excluded.head_sha, state = 'open', closed_at = NULL, " +
  "bytes_before = excluded.bytes_before, bytes_after = excluded.bytes_after, " +
  "images = excluded.images";

/** `image_cache` 命中键：`(repo, path, source_hash)`（§7.3）。 */
function cacheKey(path: string, sourceHash: string): string {
  return `${path}\u0000${sourceHash}`;
}

/** §7.2 `staging/{run_id}/{path}`；原图/产物用后缀区分。 */
function stagingKey(runId: string, path: string, kind: "orig" | "opt"): string {
  return `staging/${runId}/${path}.${kind}`;
}

/** §7.2 / §5.3 cleanup：删掉 `staging/{run_id}/` 前缀下所有对象（分页）。 */
async function deleteStagingPrefix(env: Env, runId: string): Promise<void> {
  const prefix = `staging/${runId}/`;
  let cursor: string | undefined;
  for (;;) {
    const listed = await env.STAGING.list(
      cursor ? { prefix, cursor } : { prefix },
    );
    if (listed.objects.length > 0) {
      await env.STAGING.delete(listed.objects.map((object) => object.key));
    }
    if (!listed.truncated) return;
    cursor = listed.cursor;
    if (!cursor) return;
  }
}

function errorText(err: unknown): string {
  const message =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return message.slice(0, MAX_ERROR_LENGTH);
}

/**
 * 本轮直接收尾的终态信号（停用仓库 / 私有配额超限）。
 *
 * 只在 step **外**抛出：步进重试只作用于 step 内部，这里不重试、不算失败；
 * `run()` 的 catch 会把它映射成 `skipped_disabled` 并照常走 cleanup（删暂存 + 释锁）。
 * `reason` 与 load-config 已写入 `runs.error` 的值一致（`repo_disabled` /
 * `private_quota_exceeded`），只用于日志与终态映射。
 */
class RepoDisabledSignal extends Error {
  constructor(readonly reason: SkipSignalReason = "repo_disabled") {
    super(reason);
    this.name = "RepoDisabledSignal";
  }
}

/* -------------------------------------------------------------------------- */
/* commit 步的两条交付通道                                                      */
/* -------------------------------------------------------------------------- */

/** 正向缓存回填：以新 commit 树里的真实 blob sha 记账（graphql / rest 两条通道共用）。 */
async function backfillImageCache(args: {
  env: Env;
  client: GitDataClient;
  owner: string;
  repo: string;
  installationId: number;
  repoFullName: string;
  commitSha: string;
  images: readonly OptimizedImage[];
  replays: readonly ReplayStat[];
}): Promise<void> {
  const tree = await args.client.getTreeRecursive(
    args.owner,
    args.repo,
    args.commitSha,
  );
  const shaByPath = new Map(tree.tree.map((blob) => [blob.path, blob.sha]));
  const nowIso = new Date().toISOString();
  // 每条一张一个 D1 语句，串行 200 次 ≈ 数十秒；按批提交（仍按 100 条分组规避单请求上限）。
  const writes = [
    ...args.images.map((image) =>
      args.env.DB.prepare(IMAGE_CACHE_UPSERT).bind(
        args.installationId,
        args.repoFullName,
        image.path,
        image.sourceSha,
        shaByPath.get(image.path) ?? image.resultHash,
        image.beforeBytes,
        image.afterBytes,
        nowIso,
      ),
    ),
    ...args.replays.map((r) =>
      args.env.DB.prepare(IMAGE_CACHE_UPSERT).bind(
        args.installationId,
        args.repoFullName,
        r.path,
        r.sourceHash,
        shaByPath.get(r.path) ?? r.resultHash,
        r.beforeBytes,
        r.afterBytes,
        nowIso,
      ),
    ),
  ];
  for (const group of chunk(writes, 100)) {
    await args.env.DB.batch(group);
  }
}

/**
 * 走 REST 通道交付一片（§14.14）：blob 单独上传、commit 请求体只带 sha。
 *
 * 用途：产物超过 {@link GRAPHQL_PRODUCT_CEILING}、或 GraphQL 通道重试后仍失败（§14.19 的
 * fail-open）。代价：该 commit 没有 GitHub 自动签名 → PR 没有 Verified 徽章。
 * 重放不重传：它们的 blob 已经在仓库里（`blobSha` 直接引用）。
 */
async function deliverShardViaRest(args: {
  client: GitDataClient;
  env: Env;
  runId: string;
  owner: string;
  repo: string;
  baseSha: string;
  branch: string;
  images: readonly OptimizedImage[];
  replays: readonly (ReplayStat & { blobSha: string })[];
  stats: readonly CompressionResult[];
}): Promise<{ commitSha: string; included: ReplayStat[] }> {
  const log = createLog({
    run_id: args.runId,
    repo: `${args.owner}/${args.repo}`,
  });
  const entries: Array<{ path: string; sha: string }> = [];
  for (const image of args.images) {
    const staged = await args.env.STAGING.get(
      stagingKey(args.runId, image.path, "opt"),
    );
    if (!staged) {
      throw new Error(`missing staged result for ${image.path}`);
    }
    const bytes = new Uint8Array(await staged.arrayBuffer());
    entries.push({
      path: image.path,
      sha: await args.client.createBlob(args.owner, args.repo, bytes),
    });
  }
  for (const r of args.replays) {
    entries.push({ path: r.path, sha: r.blobSha });
  }
  const baseTreeSha = await args.client.getTreeRootSha(
    args.owner,
    args.repo,
    args.baseSha,
  );
  const treeSha = await args.client.createTreeWithShas(
    args.owner,
    args.repo,
    baseTreeSha,
    entries,
  );
  const commitSha = await args.client.createCommit(args.owner, args.repo, {
    message: createCommitMessage(args.stats),
    treeSha,
    parentSha: args.baseSha,
    author: BOT_AUTHOR,
  });
  const branchRef = `heads/${args.branch}`;
  const created = await args.client.ensureRef(
    args.owner,
    args.repo,
    branchRef,
    commitSha,
  );
  if (!created.created) {
    await args.client.updateRef(args.owner, args.repo, branchRef, commitSha, {
      force: true,
    });
  }
  log.info({
    event: "commit.shard_rest_delivered",
    msg: `shard ${args.branch} delivered via REST (${args.images.length} new + ${args.replays.length} replays, unsigned commit)`,
    branch: args.branch,
    new_images: args.images.length,
    replays: args.replays.length,
  });
  return { commitSha, included: [...args.replays] };
}

/* -------------------------------------------------------------------------- */
/* GitHub 辅助                                                                 */
/* -------------------------------------------------------------------------- */

/** `createCommitOnBranch` 的入参形状（避免在调用点重复声明）。 */
type CommitOnBranchInput = Parameters<GitDataClient["createCommitOnBranch"]>[2];

/**
 * GraphQL 提交 + **一次内联重试**（§14.19）。
 *
 * 边缘 499/504 这类"通道抖动"重传一次常常就过；不叠到 Workflow 步重试上——那会重跑整步
 * （重读 staged blob、重编码 base64），大图场景等于再烧一次 CPU/内存，还可能直接 OOM。
 * 只在 {@link recoverableCommitFailure} 认为可重试时才重传，语义错误立刻上抛。
 */
async function commitOnBranchWithRetry(
  client: GitDataClient,
  owner: string,
  repo: string,
  input: CommitOnBranchInput,
): Promise<string> {
  const log = createLog({ repo: `${owner}/${repo}` });
  try {
    return await client.createCommitOnBranch(owner, repo, input);
  } catch (err) {
    if (
      !(err instanceof GithubApiError) ||
      !recoverableCommitFailure(err.status, err.message)
    ) {
      throw err;
    }
    log.warn({
      event: "commit.graphql_retry",
      msg: "graphql commit failed, retrying once",
      status: err.status,
      err,
    });
    return await client.createCommitOnBranch(owner, repo, input);
  }
}

interface GithubContext {
  client: GitDataClient;
  token: string;
}

async function githubContext(
  env: Env,
  installationId: number,
): Promise<GithubContext> {
  const { token } = await getInstallationToken({
    installationId,
    appId: env.GITHUB_APP_ID,
    privateKeyPem: env.GITHUB_PRIVATE_KEY,
    cache: MEMORY_TOKEN_CACHE,
  });
  return { client: new GitDataClient({ token }), token };
}

/**
 * 取某个 ref 指向的 **commit sha**。
 *
 * ⚠️ 跨模块缺口：`GitDataClient` 目前没有 ref 读取方法（`getTreeRootSha` 返回的是树 sha，
 * 不能当 commit 的 `parentSha`）。`RunDescriptor.base_sha` 有值时不走这里；
 * 只有 installation/schedule 这类没带 `base_sha` 的触发才需要补一次 `GET /git/ref`。
 * gitdata 侧补齐 `getRef` 后应删除本函数（错误映射复用其导出的 `toGithubApiError`）。
 */
async function fetchHeadCommitSha(
  token: string,
  owner: string,
  repo: string,
  ref: string,
): Promise<string> {
  // 注意：分支名里的 `/` 必须保持未编码（GitHub 的 `:ref` 语义）。
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo,
  )}/git/ref/${normalizeRef(ref)}`;
  const fetchImpl = globalThis.fetch as FetchLike | undefined;
  if (typeof fetchImpl !== "function") {
    throw new Error("OptimizeRun requires a fetch implementation");
  }

  let res: Response;
  try {
    res = await fetchImpl(`${GITHUB_API_BASE}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": "image-bot-cf",
      },
    });
  } catch (err) {
    throw new GithubApiError({
      status: 0,
      message: `GitHub GET ${path} network error`,
      retryable: true,
      cause: err,
    });
  }
  if (!res.ok) throw await toGithubApiError(res, "GET", path);

  const body = (await res.json()) as { object?: { sha?: unknown } };
  const sha = body.object?.sha;
  if (typeof sha !== "string" || sha.length === 0) {
    throw new GithubApiError({
      status: 502,
      message: `GitHub GET ${path} response is missing \`object.sha\``,
      retryable: true,
    });
  }
  return sha;
}

/* -------------------------------------------------------------------------- */
/* Workflow                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 投递一个分片（`commit-shard-{i}` 步骤体，§14.25）。
 *
 * 从 `commit` 步里拆出来不是为了复用，而是为了**步级内存隔离**：单片载荷 ≈ 3× base64 串
 * （additions + JSON string + UTF-8 编码），20 片挤在同一个 isolate 里连建会把 128MB 墙撞穿。
 * 输入/输出都只走可序列化元数据（`PlannedShard` → `ShardDelivery`），字节不跨步骤边界。
 *
 * 幂等：暂存分支按 run+片号唯一，每次尝试先 force 回 base；`expectedHeadOid` 钉住 base
 * 防并发。GraphQL 通道故障（§14.19 fail-open）在这一片内降级到 REST，不影响其余片。
 */
async function deliverShard(input: {
  env: Env;
  runId: string;
  installationId: number;
  repoFullName: string;
  owner: string;
  repo: string;
  baseSha: string;
  index: number;
  shard: PlannedShard;
}): Promise<ShardDelivery> {
  const {
    env,
    runId,
    installationId,
    repoFullName,
    owner,
    repo,
    baseSha,
    index,
    shard,
  } = input;
  const log = createLog({ run_id: runId, repo: repoFullName });
  const { client } = await githubContext(env, installationId);
  const images = shard.images;
  const replays = shard.replays;

  const plannedBytes =
    images.reduce((sum, image) => sum + image.afterBytes, 0) +
    replays.reduce((sum, r) => sum + r.afterBytes, 0);
  let route = deliveryRoute(images.length + replays.length, plannedBytes);

  const shardStats: CompressionResult[] = [
    ...replays.map((r) => ({
      title: `*${r.path}`,
      sizeBeforeKb: r.beforeKb,
      sizeAfterKb: r.afterKb,
    })),
    ...images.map((image) => ({
      title: `*${image.path}`,
      sizeBeforeKb: image.beforeKb,
      sizeAfterKb: image.afterKb,
    })),
  ];

  let newSha: string;
  let included: ReplayStat[] = [];
  if (route === "graphql") {
    // §14.25：载荷**懒加载**——每条只在拼请求体时取字节、编码、吐块，随即释放。
    // 提交步骤因此不再同时持有"全片 base64 + JSON 串 + UTF-8 编码"，峰值 ≈ 当前这一张。
    const additions: CommitAddition[] = [
      ...images.map((image) => ({
        path: image.path,
        load: async () => {
          const staged = await env.STAGING.get(
            stagingKey(runId, image.path, "opt"),
          );
          if (!staged) {
            throw new Error(`missing staged result for ${image.path}`);
          }
          return new Uint8Array(await staged.arrayBuffer());
        },
      })),
      // 重放取 blob 是每张一次 GitHub 请求（同样懒到拼体时）。
      ...replays.map((r) => ({
        path: r.path,
        load: () => client.getBlobRaw(owner, repo, r.blobSha),
      })),
    ];
    // 预算/日志用**记账字节**（缓存行的 result_size）。陈旧行导致实际更大时，
    // 交给 GitHub 的 45MB 硬顶 + `recoverableCommitFailure` 的 REST fail-open 兜底。
    const bytes =
      images.reduce((sum, image) => sum + image.afterBytes, 0) +
      replays.reduce((sum, r) => sum + r.afterBytes, 0);
    const maxRecorded = [
      ...images.map((i) => i.afterBytes),
      ...replays.map((r) => r.afterBytes),
    ].reduce((max, n) => Math.max(max, n), 0);
    for (const r of replays) included.push(r);
    log.info({
      event: "commit.shard_payload",
      msg:
        `shard ${shard.branch} payload ${Math.round(bytes / 1048576)}MB over ` +
        `${additions.length} files (max ${Math.round(maxRecorded / 1048576)}MB, streamed)`,
      branch: shard.branch,
      payload_mb: Math.round(bytes / 1048576),
      files: additions.length,
      max_file_mb: Math.round(maxRecorded / 1048576),
    });
    // 记录的 result_size 与实际 blob 可能略有出入（陈旧行）：真超了就改走 REST，
    // 不把整轮判死（§14.14：大图必须能被交付）。
    if (
      !withinPrBudget(
        additions.length,
        bytes,
        MAX_PR_IMAGES,
        GRAPHQL_PRODUCT_CEILING,
      )
    ) {
      log.warn({
        event: "commit.shard_budget_fallback",
        msg: `shard ${shard.branch} payload ${bytes} bytes > budget, falling back to the REST path`,
        branch: shard.branch,
        payload_bytes: bytes,
      });
      route = "rest";
    } else {
      const { headline, body } = splitCommitMessage(
        createCommitMessage(shardStats),
      );
      const staging = stagingRefForRun(`${runId}-s${index}`);
      await client.ensureRef(owner, repo, staging, baseSha);
      await client.updateRef(owner, repo, staging, baseSha, {
        force: true,
      });
      try {
        newSha = await commitOnBranchWithRetry(client, owner, repo, {
          branchName: staging,
          headline,
          body,
          additions,
          expectedHeadOid: baseSha,
        });
      } catch (err) {
        // §14.19 fail-open：通道问题（payload/边缘/5xx）重试后仍失败就换 REST，
        // 不能让一次边缘抖动把整轮判成 failed。
        if (
          !(err instanceof GithubApiError) ||
          !recoverableCommitFailure(err.status, err.message)
        ) {
          throw err;
        }
        log.warn({
          event: "commit.rest_fallback",
          msg: `shard ${shard.branch} graphql commit failed, falling back to REST`,
          scope: "shard",
          branch: shard.branch,
          status: err.status,
          err,
        });
        route = "rest";
      }
      await client.deleteRef(owner, repo, staging).catch(() => {});
    }
  }

  if (route === "rest") {
    const delivered = await deliverShardViaRest({
      client,
      env,
      runId,
      owner,
      repo,
      baseSha,
      branch: shard.branch,
      images,
      replays,
      stats: shardStats,
    });
    newSha = delivered.commitSha;
    included = delivered.included;
  }

  // 新分支要 CREATE，已存在的才 PATCH —— PATCH 不存在的 ref 会 422
  // （实测：`Reference does not exist`）。
  const branchRef = `heads/${shard.branch}`;
  const createdRef = await client.ensureRef(owner, repo, branchRef, newSha!);
  if (!createdRef.created) {
    await client.updateRef(owner, repo, branchRef, newSha!, {
      force: true,
    });
  }

  await backfillImageCache({
    env,
    client,
    owner,
    repo,
    installationId,
    repoFullName: repoFullName,
    commitSha: newSha!,
    images,
    replays: included,
  });

  return { branch: shard.branch, commitSha: newSha!, replays: included };
}

export class OptimizeRun extends WorkflowEntrypoint<Env, RunDescriptor> {
  /**
   * §2.3 compressWiki 的 wiki 通道：clone → 优化 → 直接 push wiki 默认分支。
   * 与主通道的差异：无 PR、无阈值门、无人类守卫（wiki 本来就是人编辑的）；
   * 读写全走 git 协议（isomorphic-git）——REST Git Data API 不服务 `.wiki` 仓（§11-2 判别实验）。
   * clone+优化+commit 合并为单步：wiki 极小，步进重试即整体重做（同内容 push 为 no-op）。
   */
  private async wikiPass(
    event: WorkflowEvent<RunDescriptor>,
    step: WorkflowStep,
  ): Promise<void> {
    const env = this.env;
    const params = event.payload;
    const runId = params.run_id;
    const installationId = params.installation_id;
    const slash = params.repo.indexOf("/");
    const owner = params.repo.slice(0, slash);
    const wikiRepo = params.repo.slice(slash + 1);
    const log = createLog({ run_id: runId, repo: params.repo });

    let terminalState: RunState = "done";
    let failure: unknown = null;
    let imagesTotal = 0;
    let optimizedCount = 0;

    try {
      await timed(log, "scan", () => step.do("wiki-init", STEP_CONFIG.initRun, async () => {
        await this.heartbeat(runId, installationId, params.repo);
        await env.DB.prepare(
          "INSERT OR IGNORE INTO runs " +
            "(run_id, installation_id, repo, trigger, state, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
        )
          .bind(
            runId,
            installationId,
            params.repo,
            params.trigger,
            "scanning",
            new Date().toISOString(),
          )
          .run();
      }));

      const outcome = await timed(log, "optimize", () => step.do<WikiPassOutcome>(
        "wiki-optimize-commit",
        STEP_CONFIG.optimizeBatch,
        async () => {
          await this.heartbeat(runId, installationId, params.repo);
          const { token } = await githubContext(env, installationId);

          let cloned: Awaited<ReturnType<typeof cloneWiki>>;
          try {
            cloned = await cloneWiki({ owner, wikiRepo, token });
          } catch (err) {
            if (err instanceof WikiNotFoundError) {
              return {
                status: "skipped_guard" as const,
                imagesTotal: 0,
                optimizedCount: 0,
              };
            }
            throw err;
          }

          // config 取 wiki 自己的 `.imgbotconfig`（wiki 与主仓独立配置，原版语义）
          const rawConfig = cloned.files.get(".imgbotconfig");
          const config = parseImgbotConfig(
            rawConfig ? new TextDecoder().decode(rawConfig) : null,
          );

          const patterns = compileIgnorePatterns(config.ignoredFiles);
          const allPaths = [...cloned.files.keys()].filter((p) =>
            /\.(png|jpe?g|gif|svg)$/i.test(p),
          );
          const candidates = filterIgnoredPaths(allPaths, patterns);

          const cacheRows = await env.DB.prepare(
            "SELECT path, source_hash FROM image_cache " +
              "WHERE installation_id = ? AND repo = ?",
          )
            .bind(installationId, params.repo)
            .all<{ path: string; source_hash: string }>();
          const seen = new Set(
            (cacheRows.results ?? []).map((row) =>
              cacheKey(row.path, row.source_hash),
            ),
          );

          const pending: Array<{
            path: string;
            bytes: Uint8Array;
            sourceHash: string;
          }> = [];
          for (const path of candidates) {
            const bytes = cloned.files.get(path)!;
            const sourceHash = await sha256Hex(bytes);
            if (!seen.has(cacheKey(path, sourceHash))) {
              pending.push({ path, bytes, sourceHash });
            }
          }

          const codecs = await getCodecSet();
          const changes = new Map<string, Uint8Array>();
          const results: OptimizedImage[] = [];
          for (const item of pending) {
            const outcome = await optimizeImage(item.path, item.bytes, {
              aggressive: config.aggressiveCompression,
              codecs,
            });
            if (outcome.optimized && outcome.optimizedSize !== null) {
              changes.set(item.path, outcome.optimized);
              results.push({
                path: item.path,
                sourceSha: item.sourceHash,
                resultHash: await sha256Hex(outcome.optimized),
                beforeBytes: outcome.originalSize,
                afterBytes: outcome.optimizedSize,
                beforeKb: bytesToKb(outcome.originalSize),
                afterKb: bytesToKb(outcome.optimizedSize),
              });
            } else if (
              outcome.skipped === "not_smaller" ||
              outcome.skipped === "decode_failed"
            ) {
              // 负向缓存（§7.3，wiki 同语义）
              await env.DB.prepare(IMAGE_CACHE_UPSERT)
                .bind(
                  installationId,
                  params.repo,
                  item.path,
                  item.sourceHash,
                  null,
                  item.bytes.length,
                  null,
                  new Date().toISOString(),
                )
                .run();
            }
          }

          if (results.length === 0) {
            return {
              status: "skipped_nochange" as const,
              imagesTotal: candidates.length,
              optimizedCount: 0,
            };
          }

          // wiki 无阈值门（§2.3）；commit message 同模板（原版语义）
          const message = createCommitMessage(
            results.map((r) => ({
              title: `*${r.path}`,
              sizeBeforeKb: r.beforeKb,
              sizeAfterKb: r.afterKb,
            })),
          );
          const pushed = await pushWikiChanges({
            owner,
            wikiRepo,
            token,
            branch: cloned.branch,
            baseSha: cloned.headSha,
            changes,
            message,
          });

          const nowIso = new Date().toISOString();
          for (const r of results) {
            await env.DB.prepare(IMAGE_CACHE_UPSERT)
              .bind(
                installationId,
                params.repo,
                r.path,
                r.sourceSha,
                r.resultHash,
                r.beforeBytes,
                r.afterBytes,
                nowIso,
              )
              .run();
          }
          await patchRun(env, runId, {
            state: "done",
            images_total: candidates.length,
            images_optimized: results.length,
            bytes_before: sumSizes(results).beforeBytes,
            bytes_after: sumSizes(results).afterBytes,
            commit_sha: pushed.commitSha,
          });
          return {
            status: "committed" as const,
            imagesTotal: candidates.length,
            optimizedCount: results.length,
          };
        },
      ));

      imagesTotal = outcome.imagesTotal;
      optimizedCount = outcome.optimizedCount;
      terminalState = outcome.status === "committed" ? "done" : outcome.status;
    } catch (err) {
      failure = err;
      terminalState = "failed";
    }

    try {
      await timed(log, "finish", () => step.do("cleanup", STEP_CONFIG.cleanup, async () => {
        await this.heartbeat(runId, installationId, params.repo);
        const patch: RunPatch = {
          state: terminalState,
          images_total: imagesTotal,
          images_optimized: optimizedCount,
          finished_at: new Date().toISOString(),
        };
        if (failure) patch.error = errorText(failure);
        await patchRun(env, runId, patch);
        await this.repoLock(installationId, params.repo).finish(runId);
      }));
    } catch (cleanupErr) {
      if (!failure) throw cleanupErr;
      log.error({
        event: "cleanup.wiki_failed",
        msg: `wiki cleanup failed for ${runId}`,
        err: cleanupErr,
      });
    }

    if (failure) throw failure;
  }

  async run(
    event: WorkflowEvent<RunDescriptor>,
    step: WorkflowStep,
  ): Promise<void> {
    const env = this.env;
    const params = event.payload;
    const runId = params.run_id;
    const installationId = params.installation_id;
    const { owner, repo } = splitOwnerRepo(params.repo);
    const log = createLog({ run_id: runId, repo: params.repo });

    // §2.3 compressWiki：wiki 仓走独立通道（REST Git Data API 不服务 `.wiki` 仓——
    // 判别实验见 §11-2；走 git 协议 isomorphic-git，直接推 wiki 默认分支，无 PR 无阈值门）
    if (params.repo.endsWith(".wiki")) {
      return this.wikiPass(event, step);
    }

    const events = createEventRecorder(env, {
      run_id: runId,
      repo: params.repo,
    });
    /**
     * `timed` 的薄包装：phase.start 也落 `run_events`，end 带外层测得的
     * duration_ms；每步结束（含抛错）都 flush，失败只 warn 不影响 run。
     */
    const runPhase = async <T>(
      phase: Phase,
      fn: () => Promise<T>,
    ): Promise<T> => {
      const startedAt = Date.now();
      events.add({ phase, event: `${phase}.start` });
      try {
        const result = await timed(log, phase, fn);
        events.add({
          phase,
          event: `${phase}.end`,
          duration_ms: Date.now() - startedAt,
        });
        return result;
      } finally {
        await events.flush();
      }
    };

    let terminalState: RunState = "done";
    let failure: unknown = null;
    let imagesTotal = 0;
    let optimized: OptimizedImage[] = [];
    /**
     * §14.16：被 128MB 内存墙丢掉的图。收尾写进 `runs.error`，并进 PR body 的
     * "not optimized" 折叠段（§2.2 D20）——客户仓库的维护者也能看见。
     */
    const memorySkipped: Array<{ path: string; sizeBytes: number }> = [];
    let commitSha: string | null = null;
    /** §2.2 D20/D21：本轮跳过汇总（commit 之后才有 `deferredFresh`，故此处声明）。 */
    let skipSummary: SkipSummary | null = null;
    /** D18 P3：本轮保留的分片分支（对账用）；空 = 本轮没有要留的片。 */
    let plannedBranches: string[] = [];
    // 确定赋值：load-config 步成功后才有值；失败路径 cleanup 里用 `loaded?.` 安全访问
    let loaded!: LoadConfigResult;

    try {
      /* ---------------------------------------------------------------- */
      /* ① init-run：D1 记账（幂等：run_id 已存在则直接成功）               */
      /*                                                                    */
      /* §5.4：锁在入口漏斗 `RepoLock.submit()` 里已经抢到（Workflow 实例   */
      /* 由它创建），所以这一步只做记账 + 首次续租。                         */
      /* ---------------------------------------------------------------- */
      await runPhase("lock", () => step.do("init-run", STEP_CONFIG.initRun, async () => {
        await this.heartbeat(runId, installationId, params.repo);
        await env.DB.prepare(
          "INSERT OR IGNORE INTO runs " +
            "(run_id, installation_id, repo, trigger, state, base_sha, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
          .bind(
            runId,
            installationId,
            params.repo,
            params.trigger,
            "queued",
            params.base_sha ?? null,
            new Date().toISOString(),
          )
          .run();
        return { runId };
      }));

      /* ---------------------------------------------------------------- */
      /* ② load-config：默认分支 + 根树 + `.imgbotconfig`                  */
      /* ---------------------------------------------------------------- */
      const loadedConfig = await runPhase("config", () => step.do<LoadConfigOutcome>(
        "load-config",
        STEP_CONFIG.loadConfig,
        async () => {
          await this.heartbeat(runId, installationId, params.repo);

          // 仪表盘开关必须真正生效：`repos.enabled = 0` → 本轮不扫描、不开 PR。
          // 缺行 = 默认启用（与 dashboard 的 enabled 语义一致）；不扣配额、不算失败。
          const repoRow = await env.DB.prepare(
            "SELECT enabled FROM repos WHERE installation_id = ? AND name = ?",
          )
            .bind(installationId, params.repo)
            .first<{ enabled: number | null }>();
          if (shouldSkipDisabled(repoRow?.enabled ?? null)) {
            await patchRun(env, runId, {
              state: "skipped_disabled",
              error: "repo_disabled",
            });
            return {
              kind: "skipped" as const,
              reason: "repo_disabled" as const,
            };
          }

          // D16：把描述符里的可见性回填到 `repos.is_private`（未知 = 不写）。
          if (params.private !== undefined) {
            await env.DB.prepare(
              "INSERT INTO repos (installation_id, name, is_private) VALUES (?, ?, ?) " +
                "ON CONFLICT(installation_id, name) DO UPDATE SET " +
                "is_private = excluded.is_private",
            )
              .bind(installationId, params.repo, params.private ? 1 : 0)
              .run();
          }

          // D16 运行期强制执行：计费开启时，私有仓库数超过计划上限即收尾。
          // （self-host 的 env 上限只在仪表盘开关时刻生效，run 期不拦——旧行为。）
          const quota = await checkPrivateQuota(
            env,
            installationId,
            params.private,
          );
          if (quota.skip) {
            log.warn({
              event: "config.private_quota_exceeded",
              msg: `private quota exceeded (${quota.count}/${quota.cap}), skipping run`,
              count: quota.count,
              cap: quota.cap,
            });
            await patchRun(env, runId, {
              state: "skipped_disabled",
              error: "private_quota_exceeded",
            });
            return {
              kind: "skipped" as const,
              reason: "private_quota_exceeded" as const,
            };
          }

          const { client, token } = await githubContext(env, installationId);

          // base_ref 缺失时用仓库默认分支（§5.2 描述符允许省略）
          const baseRef =
            params.base_ref || (await client.getDefaultBranch(owner, repo));

          // 固定快照：树扫描、base_tree、commit parent 全部指向同一个 commit，
          // 避免跑动期间 base 分支前移导致"旧 blob + 新树"混搭。
          const baseSha =
            params.base_sha ??
            (await fetchHeadCommitSha(token, owner, repo, baseRef));

          // 根树 sha 给 commit 步做 base_tree（commit sha 可当 tree-ish 解析）
          const rootTreeSha = await client.getTreeRootSha(owner, repo, baseSha);
          const { tree, truncated } = await client.getTreeRecursive(
            owner,
            repo,
            baseSha,
          );

          const configEntry = tree.find((entry) => entry.path === CONFIG_PATH);
          const config = configEntry
            ? parseImgbotConfig(
                new TextDecoder().decode(
                  await client.getBlobRaw(owner, repo, configEntry.sha),
                ),
              )
            : parseImgbotConfig(null);

          // D22：`schedule` 与原版一样拦**所有自动触发**（原版
          // `Schedule.ShouldOptimizeImages` 在 `CompressImages` 主流程里判定）。
          // 手动触发是用户点的，绕开；定时重扫在 cron 侧已过门，这里复核无害。
          // 门限基准沿用 D8 的替代口径：D1 里该仓库上一次 run（排除本轮），
          // 而不是原版扫 git 历史找 bot commit。
          if (config.schedule && params.trigger !== "manual") {
            const lastRow = await env.DB.prepare(
              "SELECT MAX(created_at) AS last_run_at FROM runs " +
                "WHERE installation_id = ? AND repo = ? AND run_id <> ?",
            )
              .bind(installationId, params.repo, runId)
              .first<{ last_run_at: string | null }>();
            if (
              shouldSkipForSchedule(
                config.schedule,
                params.trigger,
                lastRow?.last_run_at ?? null,
              )
            ) {
              log.info({
                event: "config.schedule_not_due",
                msg: `schedule ${config.schedule} not due yet (last run ${lastRow?.last_run_at ?? "never"}), skipping`,
                schedule: config.schedule,
                last_run_at: lastRow?.last_run_at ?? null,
              });
              await patchRun(env, runId, {
                state: "skipped_schedule",
                error: `outside_schedule: ${config.schedule}`,
              });
              return { kind: "skipped" as const, reason: "schedule" as const };
            }
          }

          // §5.3 步返回 ≤1MiB：候选清单超 2000 张先截断（分页多步属 P2）
          const imageEntries = tree.filter((entry) =>
            IMAGE_PATH_PATTERN.test(entry.path),
          );
          // 截断必须在仪表盘可见（`runs.error` 是唯一展示位），但**不让 run 失败**。
          // ⚠️ 窗口是**固定的树序前 MAX_SCAN_ENTRIES 张**：超出的尾部**不会**在后续轮次自动补上
          //（2026-12-02 核对后更正旧注释的"下一轮自然补上"）。只有 ignoredFiles 缩窄、前面文件
          // 消失，或将来做 P2 分页，尾部才会被覆盖。
          const scanNotes: string[] = [];
          const beyondScanCap = Math.max(
            0,
            imageEntries.length - MAX_SCAN_ENTRIES,
          );
          if (imageEntries.length > MAX_SCAN_ENTRIES) {
            log.warn({
              event: "scan.truncated",
              msg: `${imageEntries.length} images, truncating scan to ${MAX_SCAN_ENTRIES} (P2: paginate scan-tree)`,
              images: imageEntries.length,
              cap: MAX_SCAN_ENTRIES,
            });
            scanNotes.push(
              `scan_truncated: ${MAX_SCAN_ENTRIES} entries; ` +
                `${imageEntries.length - MAX_SCAN_ENTRIES} images beyond the cap were skipped`,
            );
          }
          if (truncated) {
            log.warn({
              event: "scan.tree_truncated",
              msg: "git tree is truncated by GitHub (§9-R10); P2 falls back to per-directory recursion",
            });
            scanNotes.push(
              "tree_truncated: GitHub tree listing was truncated; " +
                "files beyond the cap were not scanned",
            );
          }

          await patchRun(env, runId, {
            state: "scanning",
            base_sha: baseSha,
            min_kb_reduced: config.minKBReduced,
            ...(scanNotes.length > 0
              ? { error: scanNotes.join("; ").slice(0, MAX_ERROR_LENGTH) }
              : {}),
          });

          return {
            kind: "loaded" as const,
            result: {
              config,
              baseRef,
              baseSha,
              rootTreeSha,
              entries: imageEntries.slice(0, MAX_SCAN_ENTRIES),
              treeTruncated: truncated,
              beyondScanCap,
            },
          };
        },
      ));

      // 停用/超配额仓库：在 step 外结束本轮（不进重试），由 catch 映射为 skipped_disabled。
      if (loadedConfig.kind === "skipped") {
        throw new RepoDisabledSignal(loadedConfig.reason);
      }
      loaded = loadedConfig.result;

      /* ---------------------------------------------------------------- */
      /* ③ scan-tree：忽略规则 + image_cache 比对 → 分块                   */
      /* ---------------------------------------------------------------- */
      const scan = await runPhase("scan", () => step.do<ScanResult>(
        "scan-tree",
        STEP_CONFIG.scanTree,
        async () => {
          await this.heartbeat(runId, installationId, params.repo);

          const patterns = compileIgnorePatterns(loaded.config.ignoredFiles);
          const allowed = new Set(
            filterIgnoredPaths(
              loaded.entries.map((entry) => entry.path),
              patterns,
            ),
          );
          const candidates = loaded.entries.filter((entry) =>
            allowed.has(entry.path),
          );

          // §7.3：`(repo, path, source_hash)` 命中即跳过——
          // 正向（result_hash 非空）= 已优化且已提交 → 统计进重放；负向 = 已判定 not_smaller → 直接跳过
          const cached = await env.DB.prepare(
            "SELECT path, source_hash, result_hash, source_size, result_size " +
              "FROM image_cache WHERE installation_id = ? AND repo = ?",
          )
            .bind(installationId, params.repo)
            .all<CachedRow>();
          const rows = cached.results ?? [];
          const seen = new Map(
            rows.map((row) => [cacheKey(row.path, row.source_hash), row]),
          );
          // §7.3 补充：base 里的内容已经是**我们自己的产物**时也该跳过。
          // 缓存键不含产物 sha，合并 PR 后这些文件从未命中 → 每次合并都把全仓已优化图
          // 重压一遍（实测 60 张 ≈ 2 分钟的主要开销），个别还能再省几字节 →
          // 冒出"只改 1 张图"的 PR。判定见 `classifyScanEntry`。
          const ownArtifacts = new Map<string, Set<string>>();
          for (const row of rows) {
            if (row.result_hash === null) continue;
            const set = ownArtifacts.get(row.path);
            if (set) set.add(row.result_hash);
            else ownArtifacts.set(row.path, new Set([row.result_hash]));
          }

          const pending: TreeBlob[] = [];
          const replayed: ReplayStat[] = [];
          let ownArtifactsSkipped = 0;
          let negativeCached = 0;
          for (const entry of candidates) {
            const verdict = classifyScanEntry(
              entry.sha,
              seen.get(cacheKey(entry.path, entry.sha)),
              ownArtifacts.get(entry.path),
            );
            if (verdict.kind === "pending") {
              pending.push(entry);
              continue;
            }
            if (verdict.kind === "own_artifact") {
              ownArtifactsSkipped += 1;
              continue;
            }
            if (verdict.kind === "negative") {
              negativeCached += 1;
              continue;
            }
            const hit = verdict.row;
            replayed.push({
              path: entry.path,
              sourceHash: hit.source_hash,
              resultHash: hit.result_hash,
              beforeBytes: hit.source_size,
              afterBytes: hit.result_size,
              beforeKb: bytesToKb(hit.source_size),
              afterKb: bytesToKb(hit.result_size),
            });
          }
          // §14.24 粘性分片：重放固定留在产物所在的分支，新图只竞争**空闲片位**。
          // 先数当前 open 的 `imgbot*` 分支（与 cleanup 对账同一条 refs 列表接口），
          // 空闲片位数 = MAX_PR_SHARDS - N；N 已满时本轮不优化新图。
          const { client } = await githubContext(env, installationId);
          const branchesInUse = (
            await client.listRefsWithPrefix(owner, repo, IMGBOT_REF)
          ).filter(isShardBranch);
          const freshItems = pending.map((entry) => ({
            path: entry.path,
            beforeBytes: entry.size,
            entry,
          }));
          const freshPlan = planFreshShards(
            freshItems,
            loaded.config.maxFilesPerPr,
            Math.max(0, MAX_PR_SHARDS - branchesInUse.length),
          );
          const batches = planOptimizeUnits(
            freshPlan.shards.flat().map((item) => item.entry),
          );
          const deferredShards =
            freshPlan.deferredFresh === 0
              ? 0
              : shardForPullRequests(freshItems, {
                  maxFilesPerPr: loaded.config.maxFilesPerPr,
                }).slice(freshPlan.shards.length).length;
          if (freshPlan.deferredFresh > 0) {
            // §15.2 裁决码 pr_limit：分片上限（D19 maxFilesPerPr + MAX_PR_SHARDS）导致
            // 这批新图本轮排不进来。聚合一行，回答"这轮为什么少优化了 N 张"。
            events.add({
              phase: "scan",
              event: "decision",
              level: "info",
              reason: "pr_limit",
              payload: {
                count: freshPlan.deferredFresh,
                shards: deferredShards,
                max_files_per_pr: loaded.config.maxFilesPerPr,
                shards_in_use: branchesInUse.length,
              },
            });
            log.info({
              event: "scan.wave_deferred",
              msg: `wave 1 — ${freshPlan.deferredFresh} new images (${deferredShards} shards) deferred to a later run`,
              images: freshPlan.deferredFresh,
              shards: deferredShards,
            });
          }

          // §15.2 聚合裁决：缓存命中与 ignoredFiles 都是"正常没动"，逐张落行会把时间线淹掉，
          // 所以每轮各一行；它们回答的是"这轮为什么只有这么几张在动"。
          const cachedSkipped = candidates.length - pending.length;
          if (cachedSkipped > 0) {
            events.add({
              phase: "scan",
              event: "decision",
              level: "info",
              reason: "cache_hit",
              payload: {
                count: cachedSkipped,
                replayed: replayed.length,
                own_artifact: ownArtifactsSkipped,
                negative: negativeCached,
              },
            });
          }
          const ignoredCount = loaded.entries.length - candidates.length;
          if (ignoredCount > 0) {
            events.add({
              phase: "scan",
              event: "decision",
              level: "info",
              reason: "ignored",
              payload: { count: ignoredCount },
            });
          }

          await patchRun(env, runId, {
            state: "optimizing",
            images_total: candidates.length,
          });

          // 与 optimize 回调同理：step 回调与编排层不在同一 isolate，必须就地落库。
          await events.flush();

          return {
            batches,
            imagesTotal: candidates.length,
            cachedSkipped: candidates.length - pending.length,
            replayed,
            ownArtifactsSkipped,
            negativeCached,
            deferred: freshPlan.deferredFresh,
            deferredShards,
            // §14.24：提交期必须用**同一份**片位快照，否则步骤重试（例如 commit 步 OOM）
            // 会因为自己刚创建的分支而重排计划，把已优化的新图挤成"延后"（真仓实测丢 5 张）。
            branchesInUse,
          };
        },
      ));
      imagesTotal = scan.imagesTotal;

      /* ---------------------------------------------------------------- */
      /* ④ optimize-batch-{i}：逐图取 blob → 优化 → 建 blob → R2 暂存      */
      /*                                                                  */
      /* §14.16 两层内存隔离：                                            */
      /*   ① 切块同时受张数与源字节约束（`planOptimizeUnits`），不把一堆   */
      /*      高熵大图塞进同一个 isolate；                                */
      /*   ② 整块失败（典型：workerd 128MB 墙直接杀进程，块内 try/catch    */
      /*      拦不到）→ 逐张重跑成独立步骤，谁再失败就只丢谁。            */
      /* ---------------------------------------------------------------- */

      /**
       * 单张图的完整处理：取 blob → 优化/容器兜底 → 暂存 R2 → 统计。
       *
       * 抽成函数是为了让编排层能在"整块失败"后按**单图步骤**重跑：
       * OOM 杀掉的是 isolate，只有步级隔离能把损失限制在一张图上。
       */
      const optimizeOne = async (
        entry: TreeBlob,
        client: GitDataClient,
        codecs: CodecSet,
        preloaded?: Uint8Array,
      ): Promise<BatchResult> => {
        const outcome: BatchResult = { optimized: [], skipped: [] };
        /**
         * §14.23：产物超过 GitHub 签名提交（GraphQL）的 20MB 上限 → **不交付**。
         *
         * 产品决定：这类图稀有，与其为它维护一条无徽章的 REST 旁路，不如忽略并在 PR 里披露。
         * 判定是确定性的（同一源 + 同一工具链 ⇒ 同一产物），所以写负向缓存，别每轮重压一遍。
         */
        const skipOverSignedCeiling = async (
          productBytes: number,
          sourceBytes: number,
        ): Promise<boolean> => {
          if (productBytes <= GRAPHQL_PRODUCT_CEILING) return false;
          log.warn({
            event: "optimize.product_too_large",
            msg: `${entry.path}: ${productBytes} bytes exceeds the signed-commit ceiling (${GRAPHQL_PRODUCT_CEILING}); skipping (product_too_large)`,
            path: entry.path,
            product_bytes: productBytes,
            ceiling_bytes: GRAPHQL_PRODUCT_CEILING,
            skip_reason: "product_too_large",
          });
          outcome.skipped.push({
            path: entry.path,
            reason: "product_too_large",
            sizeBytes: sourceBytes,
          });
          events.add({
            phase: "optimize",
            event: "decision",
            level: "info",
            image_path: entry.path,
            reason: "product_too_large",
            payload: { size_bytes: sourceBytes },
          });
          await env.DB.prepare(IMAGE_CACHE_UPSERT)
            .bind(
              installationId,
              params.repo,
              entry.path,
              entry.sha,
              null,
              sourceBytes,
              null,
              new Date().toISOString(),
            )
            .run();
          return true;
        };
        try {
          // 批次步骤已一次性取过 blob：优先复用，避免同一张图在同一轮下载两次。
          const original =
            preloaded ?? (await client.getBlobRaw(owner, repo, entry.sha));
          await env.STAGING.put(
            stagingKey(runId, entry.path, "orig"),
            original,
          );

          const optimizedImage = await optimizeImage(entry.path, original, {
            aggressive: loaded.config.aggressiveCompression,
            codecs,
          });
          if (
            !optimizedImage.optimized ||
            optimizedImage.optimizedSize === null
          ) {
            const reason = optimizedImage.skipped ?? "not_smaller";
            // §6.3 超大图兜底：too_large 交给容器原生工具链（失败返回 null）。
            // 上限见 MAX_CONTAINER_INPUT_BYTES（§14.25：24MB，裸字节传输）；超限就不发请求。
            let rescued: Uint8Array | null = null;
            let containerTool: string | undefined;
            if (reason === "too_large") {
              if (withinContainerInputCap(original.length)) {
                const over = await optimizeViaContainer(
                  env,
                  entry.path,
                  original,
                  loaded.config.aggressiveCompression,
                  runId,
                );
                rescued = over.optimized;
                containerTool = over.tool;
                // §14.25：容器是稀有路径（每仓几张），每张一行，OOM 复盘时能对上号。
                log.info({
                  event: "optimize.container_ran",
                  msg:
                    `${entry.path}: container ${over.tool} ` +
                    `${Math.round(original.length / 1048576)}MB → ` +
                    `${rescued ? Math.round(rescued.length / 1048576) : 0}MB`,
                  path: entry.path,
                  tool: over.tool,
                  runtime: over.runtime ?? null,
                  input_mb: Math.round(original.length / 1048576),
                  output_mb: rescued ? Math.round(rescued.length / 1048576) : 0,
                });
                // §15.2 裁决码 container_channel：这张图走了容器通道（含未被救回的情况）。
                // 与上面的日志互补——日志 14 天，这条进 D1 90 天且能和 runs/pulls join。
                events.add({
                  phase: "optimize",
                  event: "decision",
                  level: "info",
                  image_path: entry.path,
                  reason: "container_channel",
                  payload: {
                    tool: over.tool,
                    runtime: over.runtime ?? null,
                    input_bytes: original.length,
                    output_bytes: rescued ? rescued.length : null,
                    rescued: rescued !== null,
                  },
                });
              } else {
                log.warn({
                  event: "optimize.container_input_too_large",
                  msg: `${entry.path}: ${original.length} bytes exceeds container input cap (${MAX_CONTAINER_INPUT_BYTES}); skipping (too_large)`,
                  path: entry.path,
                  size_bytes: original.length,
                  cap_bytes: MAX_CONTAINER_INPUT_BYTES,
                  reason: "too_large",
                });
              }
            }
            if (rescued) {
              // §6.4 容器侧口径：不做全量解码（它们正是"解码会撞墙"才被送进容器的），
              // 但结构必须自洽——截断/损坏的产物一样会毁仓库，宁可少优化。
              if (!validateContainerOutput(entry.path, rescued)) {
                log.warn({
                  event: "optimize.container_invalid_output",
                  msg: `${entry.path}: container output failed structural validation; discarding (decode_failed)`,
                  path: entry.path,
                  tool: containerTool,
                  skip_reason: "decode_failed",
                });
                outcome.skipped.push({
                  path: entry.path,
                  reason: "decode_failed",
                  tool: containerTool,
                  sizeBytes: original.length,
                });
                events.add({
                  phase: "optimize",
                  event: "decision",
                  level: "info",
                  image_path: entry.path,
                  reason: "decode_failed",
                  payload: { size_bytes: original.length },
                });
                return outcome;
              }
              if (
                await skipOverSignedCeiling(rescued.length, original.length)
              ) {
                return outcome;
              }
              await env.STAGING.put(
                stagingKey(runId, entry.path, "opt"),
                rescued,
              );
              outcome.optimized.push({
                path: entry.path,
                sourceSha: entry.sha,
                resultHash: await sha256Hex(rescued),
                beforeBytes: original.length,
                afterBytes: rescued.length,
                beforeKb: bytesToKb(original.length),
                afterKb: bytesToKb(rescued.length),
              });
              return outcome;
            }
            outcome.skipped.push({
              path: entry.path,
              reason,
              tool: containerTool,
              sizeBytes: original.length,
            });
            events.add({
              phase: "optimize",
              event: "decision",
              level: "info",
              image_path: entry.path,
              reason,
              payload: { size_bytes: original.length },
            });
            // 负向缓存（§7.3）：确定性"不会更小"结论入库，免得每轮重试。
            // 注意：`too_large` 若是容器给出的 `error:not_smaller`，同样是确定性结论——
            // 不缓存会让这些大图每轮被重新送去容器（真仓实测 8 张 UHD 图）。
            if (isDefinitiveSkip(reason, containerTool)) {
              await env.DB.prepare(IMAGE_CACHE_UPSERT)
                .bind(
                  installationId,
                  params.repo,
                  entry.path,
                  entry.sha,
                  null,
                  optimizedImage.originalSize,
                  null,
                  new Date().toISOString(),
                )
                .run();
            }
            return outcome;
          }

          if (
            await skipOverSignedCeiling(
              optimizedImage.optimizedSize,
              optimizedImage.originalSize,
            )
          ) {
            return outcome;
          }

          // R1 后（§4.3 方案 A）：字节经 GraphQL FileAddition 一次性入库，
          // 不再逐图 POST /git/blobs（省 N 次内容写入配额，§4.2/§9-R2）
          await env.STAGING.put(
            stagingKey(runId, entry.path, "opt"),
            optimizedImage.optimized,
          );

          // 正向缓存改到 commit 成功后回填（阈值门可能整轮放弃提交，
          // 提前入缓存会让统计重放虚报"已在 PR 里"）
          outcome.optimized.push({
            path: entry.path,
            sourceSha: entry.sha,
            resultHash: await sha256Hex(optimizedImage.optimized),
            beforeBytes: optimizedImage.originalSize,
            afterBytes: optimizedImage.optimizedSize,
            beforeKb: bytesToKb(optimizedImage.originalSize),
            afterKb: bytesToKb(optimizedImage.optimizedSize),
          });
        } catch (err) {
          // 429 / 次级限速 / 5xx：原样抛，步进重试退避消化（§4.2）
          if (err instanceof GithubApiError && err.retryable) throw err;
          // blob 在扫描后被删/被改（404/422）：只跳过这一张，不炸整个 run
          if (
            err instanceof GithubApiError &&
            (err.status === 404 || err.status === 422)
          ) {
            log.warn({
              event: "optimize.blob_unavailable",
              msg: `${entry.path}: GitHub ${err.status}, skipping`,
              path: entry.path,
              status: err.status,
              err,
            });
            outcome.skipped.push({
              path: entry.path,
              reason: "decode_failed",
              sizeBytes: entry.size,
            });
            events.add({
              phase: "optimize",
              event: "decision",
              level: "info",
              image_path: entry.path,
              reason: "decode_failed",
              payload: { size_bytes: entry.size },
            });
            return outcome;
          }
          throw err;
        }
        return outcome;
      };

      /**
       * 批次队列（步骤名确定性，重放同一输入得到同一序列）：
       *   - 初始项 = scan-tree 切出的 `optimize-batch-{i}`；
       *   - 某步按估算解码内存收口后，剩余条目以 `optimize-batch-{i}-r{k}` 插回队列
       *     继续跑（`k` 对同一原始批次从 0 递增，不丢不重排）。
       */
      interface BatchTask {
        name: string;
        index: number;
        /** 后续步骤的轮次 `k`（`optimize-batch-{i}-r{k}`）；原批次缺省。 */
        followup?: number;
        entries: TreeBlob[];
      }

      const batchResults: BatchResult[] = [];
      const batchQueue: BatchTask[] = scan.batches.map((entries, index) => ({
        name: `optimize-batch-${index}`,
        index,
        entries,
      }));
      const followupCounts = scan.batches.map(() => 0);

      while (batchQueue.length > 0) {
        const task = batchQueue.shift()!;
        const { index } = task;
        try {
          const result = await runPhase("optimize", () => step.do<BatchStepResult>(
            task.name,
            STEP_CONFIG.optimizeBatch,
            async () => {
              await this.heartbeat(runId, installationId, params.repo);
              const { client } = await githubContext(env, installationId);
              const codecs = await getCodecSet();
              const outcome: BatchStepResult = {
                optimized: [],
                skipped: [],
                leftovers: [],
              };

              // 块本身 ≤8MB 源字节：一次性取下来，按顺序与 entries 对齐。
              // 并发 = 1（§6.2：128MB 内存墙）。
              const blobs = await mapLimit(task.entries, 1, (entry) =>
                client.getBlobRaw(owner, repo, entry.sha),
              );
              // §14.16：按**累计估算解码内存**收口，而不是只信源字节代理。
              // 超出的条目原样进 leftovers，由编排层插回队列继续跑。
              const estimates = blobs.map((blob, i) =>
                estimateImageDecodeBytes(task.entries[i].path, blob),
              );
              const plan = splitByDecodeBudget(task.entries, estimates);
              // 第一张就超预算：让它独占这一步（否则 leftovers 会原样插回队列 → 死循环），
              // 单图守卫 / 兜底逻辑照旧裁决它。
              const head =
                plan.head.length > 0 ? plan.head : task.entries.slice(0, 1);
              outcome.leftovers =
                plan.head.length > 0 ? plan.leftovers : task.entries.slice(1);

              // head 是 entries 的前缀，blobs[i] 与之一一对应（避免二次下载）。
              for (let i = 0; i < head.length; i += 1) {
                const one = await optimizeOne(
                  head[i],
                  client,
                  codecs,
                  blobs[i],
                );
                outcome.optimized.push(...one.optimized);
                outcome.skipped.push(...one.skipped);
              }

              // 缓冲必须在**本回调内**落库：step 回调与编排层不在同一 isolate，
              // 回调里 `events.add` 的行若留到 runPhase.finally 再 flush 就是丢
              // （2026-12-03 真仓验收：1153 张图、1100+ 次跳过，run_events 里 0 行 decision）。
              await events.flush();

              return outcome;
            },
          ));
          batchResults.push(result);
          if (result.leftovers.length > 0) {
            const k = followupCounts[index] ?? 0;
            followupCounts[index] = k + 1;
            batchQueue.push({
              name: `optimize-batch-${index}-r${k}`,
              index,
              followup: k,
              entries: result.leftovers,
            });
          }
        } catch (err) {
          // 限速/5xx 让步进重试已经消化过了：不要再用单图模式重复烧一遍。
          // 尽力而为：跨重放时错误只剩 `{name, message}`（平台不保留类身份），
          // 认不出来也只是多跑一遍单图步骤，最终仍由下面的 rethrow 收口。
          if (err instanceof GithubApiError && err.retryable) throw err;
          // 整块失败：块内 try/catch 拦不到 OOM（isolate 已死）。按单图独立步骤重跑，
          // 让"一张图打满内存"只损失这一张，其它图照常进 PR（§14.16）。
          log.warn({
            event: "optimize.batch_failed",
            msg: `${task.name} failed; retrying ${task.entries.length} image(s) one by one`,
            batch: task.name,
            images: task.entries.length,
            err,
          });
          for (let j = 0; j < task.entries.length; j++) {
            const entry = task.entries[j];
            // 原批次保持旧命名 `optimize-image-{i}-{j}`；后续步骤带上轮次后缀，
            // 保证同一 run 内步骤名唯一且确定性。
            const singleName =
              task.followup === undefined
                ? `optimize-image-${index}-${j}`
                : `optimize-image-${index}-r${task.followup}-${j}`;
            try {
              const single = await runPhase("optimize", () => step.do<BatchResult>(
                singleName,
                STEP_CONFIG.optimizeSingle,
                async () => {
                  await this.heartbeat(runId, installationId, params.repo);
                  const { client } = await githubContext(env, installationId);
                  const codecs = await getCodecSet();
                  const single = await optimizeOne(entry, client, codecs);
                  await events.flush();
                  return single;
                },
              ));
              batchResults.push(single);
            } catch (err2) {
              // 单图仍然炸：只有确认是内存墙才降级为"跳过这张"。
              // 其它错误（GitHub 故障 / R2 写失败）原样抛——run 该失败就失败。
              if (!isMemoryLimitError(err2)) throw err2;
              log.warn({
                event: "optimize.memory_skipped",
                msg: `${entry.path}: 128MB memory wall on a single image; skipping (out_of_memory)`,
                path: entry.path,
                size_bytes: entry.size,
                reason: "out_of_memory",
              });
              memorySkipped.push({ path: entry.path, sizeBytes: entry.size });
              events.add({
                phase: "optimize",
                event: "decision",
                level: "info",
                image_path: entry.path,
                reason: "out_of_memory",
                payload: { size_bytes: entry.size },
              });
            }
          }
        }
      }

      optimized = batchResults.flatMap((result) => result.optimized);

      /* ---------------------------------------------------------------- */
      /* ⑤ commit：阈值门 → 树（sha 引用）→ commit → 重建 imgbot 分支      */
      /* ---------------------------------------------------------------- */
      const planned = await runPhase("commit", () => step.do<CommitPlanOutcome>(
        "commit",
        STEP_CONFIG.commit,
        async () => {
          await this.heartbeat(runId, installationId, params.repo);

          // R9（2026-11-28）：**过期 base 守卫**。push 的 base_sha 来自 payload；
          // Redeliver 旧事件或乱序投递会把它钉在旧 commit 上 —— 照常提交会让 imgbot
          // 分支建在旧树上，PR 相对新 master 就是一次回滚。宁可跳过，交给后到的事件
          // 或 03:00 的定时任务（判据见 `isStaleBase`）。
          const { client } = await githubContext(env, installationId);
          const headNow = await client.getRefCommitSha(
            owner,
            repo,
            loaded.baseRef,
          );
          if (isStaleBase(loaded.baseSha, headNow)) {
            await patchRun(env, runId, {
              state: "skipped_guard",
              error: "stale_base",
            });
            return { status: "skipped_guard" as const };
          }

          const summary = sumSizes(optimized);

          await patchRun(env, runId, {
            state: "committing",
            images_optimized: optimized.length,
            bytes_before: summary.beforeBytes,
            bytes_after: summary.afterBytes,
          });

          // §5.1：既没有新优化、也没有任何重放 → 无事可做。
          // 注意：**只有重放**的 run 不能在这里返回 —— 待合并 PR 里的内容就是重放，
          // 提前返回会让分片计划变成空，对账就会把待合并的 PR 当垃圾清掉（D18 P3 实测教训）。
          if (optimized.length === 0 && scan.replayed.length === 0) {
            return { status: "skipped_nochange" as const };
          }

          // §2.1 / §2.3：阈值门先于 commit（原版同样先判阈值）。
          // 累积式提交下口径 = 全量（重放 + 本批）：首轮等价于本批，后续轮避免小增量被误挡。
          const replayed = scan.replayed;
          const fullResults: CompressionResult[] = [
            ...replayed.map((r) => ({
              title: `*${r.path}`,
              sizeBeforeKb: r.beforeKb,
              sizeAfterKb: r.afterKb,
            })),
            ...optimized.map((image) => ({
              title: `*${image.path}`,
              sizeBeforeKb: image.beforeKb,
              sizeAfterKb: image.afterKb,
            })),
          ];
          const fullSummary = sumSizes([...replayed, ...optimized]);
          if (!thresholdGate(loaded.config.minKBReduced, fullSummary.savedKb)) {
            return { status: "skipped_threshold" as const };
          }

          // §2.2：commit message 逐字用模板（含 `*Total` 与 Signed-off-by 原样行，D6）
          const message = createCommitMessage(fullResults);

          // §2.1 人类改动中止：`imgbot*` 任一 tip 非 bot 所为 → 中止（对照原版守卫）。
          // D18 P3：守卫逐片做，顺带把各片 tip 树抓成快照——重放要跨分片查找（§14.10）。
          // 这段抽在 `replay-plan.ts` 里，client 可注入，单测用假实现秒级复现。
          const shardTips = await scanShardTips(client, owner, repo, BOT_NAME);
          if (shardTips.humanBranch) {
            await patchRun(env, runId, { state: "aborted_by_human" });
            return { status: "aborted" as const };
          }
          // P1(TOCTOU)：守卫时刻的 tip 快照，force 落地前复核用。
          // 分支缺失 → 首建于 base（此时 tip = base 本身，force 落地的复核基线也随之取 base）。
          let guardTipSha: string | null = shardTips.imgbotTipSha;
          if (!guardTipSha) {
            await client.ensureRef(owner, repo, IMGBOT_REF, loaded.baseSha);
            guardTipSha = loaded.baseSha;
          }

          // R1（§4.3 方案 A）：GraphQL createCommitOnBranch —— GitHub 自动 PGP 签名。
          // D5（终稿·暂存分支重建）：历史 = base + 单 commit（可合并性同原版 rebase 效果）；
          // 但**不**把 imgbot 重置到 base——瞬时空 PR 会被 GitHub 自动关闭（实测
          // head_ref_force_pushed → closed 同秒发生）。改为：暂存分支上原子产出 commit，
          // 再把 imgbot 一次性 force 落到该 commit（目标非空，PR 正常跟进更新）。
          const baseTreeMap = new Map(
            loaded.entries.map((e) => [e.path, e.sha]),
          );

          // P1（静默回滚修复）：重放产物只能从 `imgbot*` tip 的树里取 blob。
          // tip 树被 GitHub 截断（§9-R10）时，部分重放会找不到产物被丢弃，
          // 而 base 里是原图 → PR 里这些文件会**静默退回未优化版本**。
          // 截断对同一 base 快照是确定性的（重试无用），所以显式中止，不交出错误 PR。
          const shardBranchesSeen = shardTips.branches;

          const replayCandidates = scan.replayed.filter(
            (r) => baseTreeMap.get(r.path) !== r.resultHash, // base 已含产物（合并后）→ 无需重放
          );
          // §14.11：重放只认"记账过的产物"。分片 tip 的树里含外片路径的**旧 base 版本**，
          // 那可能是未优化的原图——按"与 base 不同"采信会静默回滚（实测：041 的原图被
          // 提交进了 PR #25）。索引直接从 D1 取，避免把大 Map 塞进 step 结果（≤1MiB）。
          const artifactRows = await env.DB.prepare(
            "SELECT path, result_hash FROM image_cache " +
              "WHERE installation_id = ? AND repo = ? AND result_hash IS NOT NULL",
          )
            .bind(installationId, params.repo)
            .all<{ path: string; result_hash: string }>();
          const ownArtifacts = new Map<string, Set<string>>();
          for (const row of artifactRows.results ?? []) {
            const set = ownArtifacts.get(row.path);
            if (set) set.add(row.result_hash);
            else ownArtifacts.set(row.path, new Set([row.result_hash]));
          }
          const { planned: plannedReplays, stale: staleReplays } =
            resolveReplays(
              replayCandidates,
              baseTreeMap,
              shardTips.tips,
              ownArtifacts,
            );
          const droppedReplays = staleReplays.length;
          if (
            shouldAbortForTruncatedReplays(
              loaded.treeTruncated || shardTips.truncated,
              droppedReplays,
            )
          ) {
            const note = `truncated_tree_lost_replays: ${droppedReplays} files`;
            log.warn({
              event: "commit.truncated_replays_aborted",
              msg: `${note}, aborting run`,
              dropped_replays: droppedReplays,
            });
            await patchRun(env, runId, { state: "failed", error: note });
            return { status: "failed" as const };
          }
          // 非截断树下的缺失 = 陈旧缓存行（产物不可达）。**必须删掉**：否则正向行
          // 会让后续每轮都判定"已优化但取不到 blob"，永远跳过（实测重推后 0 张被优化）。
          for (const r of staleReplays) {
            await env.DB.prepare(
              "DELETE FROM image_cache WHERE installation_id = ? AND repo = ? " +
                "AND path = ? AND source_hash = ?",
            )
              .bind(installationId, params.repo, r.path, r.sourceHash)
              .run();
          }
          if (staleReplays.length > 0) {
            log.info({
              event: "commit.stale_cache_dropped",
              msg: `dropped ${staleReplays.length} stale cache rows for re-optimization`,
              rows: staleReplays.length,
            });
          }

          // D18：多片路径。按 `maxFilesPerPr` 切片；单片仓继续走下面的旧路径（零变化）。
          // 过滤后仍可能一场空（陈旧缓存行）：此时才是真正的 nochange。
          const debug = {
            optimized: optimized.length,
            replayed: scan.replayed.length,
            tipFiles: shardTips.tips.reduce(
              (sum, tip) => sum + tip.tree.size,
              0,
            ),
            planned: plannedReplays.length,
            stale: staleReplays.length,
            branches: shardBranchesSeen,
            // B-4（§14.18 波次重传）：内容已在 tip、跳过整片上传的分片数。
            // 循环里累加，随后回填终值（两处返回共用这一个 debug 对象）。
            unchanged: 0,
          };
          if (optimized.length === 0 && plannedReplays.length === 0) {
            return { status: "skipped_nochange" as const, debug };
          }

          // §14.24 粘性分片：重放固定留在产物所在的分支，新图只进空闲分支。
          // 这样已存在的片内容不变，`shardMatchesTip` 继续命中、0 字节重传。
          const replayItems = plannedReplays.map((r) => ({
            path: r.path,
            branch: r.branch,
            kind: "replay" as const,
            replay: r,
            beforeBytes: r.afterBytes,
          }));
          const freshItems = optimized.map((image) => ({
            path: image.path,
            kind: "opt" as const,
            image,
            beforeBytes: image.beforeBytes,
          }));
          // 兜底：树被截断或新图装不下时，回退到旧的"全部重排 + trimShards"装配。
          const legacyPlan = () =>
            trimShards(
              planPrShards(
                [...freshItems, ...replayItems],
                loaded.config.maxFilesPerPr,
              ),
              MAX_PR_SHARDS,
              (item) => item.kind === "opt",
            );

          let shardPlan: ReturnType<typeof legacyPlan>["shards"];
          let deferredFresh = 0;
          if (shardTips.truncated) {
            // 截断树里的分支归属不可靠：保守用旧装配，避免把重放绑错分支。
            const legacy = legacyPlan();
            shardPlan = legacy.shards;
            deferredFresh = legacy.deferred.length;
            log.info({
              event: "commit.truncated_tips_fallback",
              msg: "truncated shard tips; falling back to full repack",
            });
          } else {
            const sticky = assembleStickyShards({
              replays: replayItems,
              fresh: freshItems,
              maxFilesPerPr: loaded.config.maxFilesPerPr,
              // 用扫描期快照（而不是本轮 tips）：重试时计划必须与首次一致，
              // 已提交的片由 `shardMatchesTip` 幂等跳过。
              branchesInUse: scan.branchesInUse,
              maxShards: MAX_PR_SHARDS,
            });
            // §14.24：`deferredFresh > 0` 是正常情况（重放占满片位），**不是**重排的理由——
            // 重排会把所有旧片的内容挪一遍，反而把 §14.18 的整片跳过全部打掉（真仓实测：
            // 8 个旧片里 5 个 head 变了）。装不下的新图延后即可，重放原样保留。
            shardPlan = sticky.shards.map((shard) => ({
              branch: shard.branch,
              items: [...shard.replays, ...shard.fresh],
            }));
            deferredFresh = sticky.deferredFresh;
            log.info({
              event: "commit.sticky_plan",
              msg:
                `sticky plan — ${shardPlan.length} shards ` +
                `(${replayItems.length} replays, ${freshItems.length} fresh, ` +
                `${deferredFresh} fresh deferred)`,
              shards: shardPlan.length,
              replays: replayItems.length,
              fresh: freshItems.length,
              deferred_fresh: deferredFresh,
            });
          }
          // 扫描阶段已按轮预算切过，这里再超限只可能是重放占位变化 → 把尾部新图延后
          if (deferredFresh > 0) {
            log.info({
              event: "commit.deferred_fresh",
              msg:
                `commit deferred ${deferredFresh} fresh results past the shard cap ` +
                "(they will be re-optimized next run)",
              count: deferredFresh,
            });
          }
          // 对账的权威依据：本轮计划里应该存在哪些分支
          plannedBranches = shardPlan.map((plan) => plan.branch);

          // 成本护栏：**只有重放、单片、且内容与现有 imgbot tip 完全一致**时不下发提交。
          // 否则每次 push 都会把整份 PR 重新上传一遍（旧行为是直接 nochange）。
          // 判据是"要提交的 blob 已经在 imgbot tip 里"，不是"缓存说要重放"。
          const imgbotTipTree = shardTips.tips.find(
            (tip) => tip.branch === "imgbot",
          )?.tree;
          if (
            optimized.length === 0 &&
            shardPlan.length === 1 &&
            shardPlan[0].items.every(
              (item) =>
                item.kind === "replay" &&
                imgbotTipTree?.get(item.replay.path)?.sha ===
                  item.replay.blobSha,
            )
          ) {
            return {
              status: "skipped_nochange" as const,
              branches: shardPlan.map((plan) => plan.branch),
              debug,
            };
          }

          // §14.24：单片但落在非 `imgbot` 分支（只剩 imgbot-N 的重放）也必须走分片循环，
          // 否则会被旧单片路径重新收敛回 imgbot，破坏"重放固定留在原分支"。
          //
          // §14.25：这里**只算计划**（分片 + 哪些片内容已在 tip）。真正的载荷构造与投递
          // 交给外层逐片 `commit-shard-{i}` 步骤——单片载荷 ≈ 3× base64 串，20 片挤在同一
          // isolate 里连建成会把 128MB 墙撞穿（真仓 run dd12a660：首试 39s 被杀）。
          if (shardPlan.length > 1 || shardPlan[0]?.branch !== "imgbot") {
            // B-4（§14.18 波次重传）：按分支索引 tip，逐片判定"内容是否已经原样在 tip 里"。
            const tipByBranch = new Map(
              shardTips.tips.map((tip) => [tip.branch, tip]),
            );
            let unchangedShards = 0;
            const plannedShards: PlannedShard[] = [];
            for (const plan of shardPlan) {
              const images = plan.items
                .filter((item) => item.kind === "opt")
                .map((item) => item.image);
              const replays = plan.items
                .filter((item) => item.kind === "replay")
                .map((item) => item.replay);
              if (images.length + replays.length === 0) continue;

              // B-4：纯重放片的内容若与目标分支 tip 完全一致 → 整片跳过投递（省掉
              // additions/createBlob 的全量重传）。不投递、不更新 ref、不回填缓存：
              // 缓存行本来就来自 tip，重填是幂等废物。截断树不判（缺路径无法证明一致）。
              const tip = tipByBranch.get(plan.branch);
              const unchanged =
                images.length === 0 &&
                tip !== undefined &&
                !tip.truncated &&
                shardMatchesTip({
                  overlay: new Map(replays.map((r) => [r.path, r.blobSha])),
                  baseTree: baseTreeMap,
                  tipTree: tip.tree,
                  isImagePath: (path) => IMAGE_PATH_PATTERN.test(path),
                });
              if (unchanged && tip) {
                unchangedShards += 1;
                log.info({
                  event: "commit.shard_unchanged",
                  msg: `shard ${plan.branch} content already at tip (${replays.length} replays), skipping upload`,
                  branch: plan.branch,
                  replays: replays.length,
                });
              }
              plannedShards.push({
                branch: plan.branch,
                images,
                replays,
                unchangedCommitSha: unchanged && tip ? tip.commitSha : null,
              });
            }

            debug.unchanged = unchangedShards;
            if (plannedShards.length === 0) {
              return {
                status: "skipped_nochange" as const,
                branches: shardPlan.map((plan) => plan.branch),
                debug,
              };
            }
            return {
              status: "sharded" as const,
              shards: plannedShards,
              branches: shardPlan.map((plan) => plan.branch),
              baseSha: loaded.baseSha,
              deferredFresh,
              debug,
            };
          }

          // §14.14：单片载荷超 GraphQL envelope 时改走 REST（blob 单独上传，请求体只带 sha），
          // 否则超过 GraphQL 产物上限的文件永远送不出去——那与"处理全部图片"的目标冲突。
          const projectedCount = optimized.length + plannedReplays.length;
          const projectedBytes =
            optimized.reduce((sum, image) => sum + image.afterBytes, 0) +
            plannedReplays.reduce((sum, r) => sum + r.afterBytes, 0);
          if (deliveryRoute(projectedCount, projectedBytes) === "rest") {
            const delivered = await deliverShardViaRest({
              client,
              env,
              runId,
              owner,
              repo,
              baseSha: loaded.baseSha,
              branch: "imgbot",
              images: optimized,
              replays: plannedReplays,
              stats: fullResults,
            });
            await backfillImageCache({
              env,
              client,
              owner,
              repo,
              installationId,
              repoFullName: params.repo,
              commitSha: delivered.commitSha,
              images: optimized,
              replays: delivered.included,
            });
            await patchRun(env, runId, { commit_sha: delivered.commitSha });
            return {
              status: "committed" as const,
              commitSha: delivered.commitSha,
              deferredFresh,
              debug,
            };
          }

          const additions: CommitAddition[] = [];
          // §14.25：单片路径同样懒加载（预算仍按记账字节，超了交给 REST fail-open）。
          for (const image of optimized) {
            additions.push({
              path: image.path,
              load: async () => {
                const staged = await env.STAGING.get(
                  stagingKey(runId, image.path, "opt"),
                );
                if (!staged) {
                  throw new Error(`missing staged result for ${image.path}`);
                }
                return new Uint8Array(await staged.arrayBuffer());
              },
            });
          }
          const includedReplay: ReplayStat[] = [];
          for (const r of plannedReplays) {
            additions.push({
              path: r.path,
              load: () => client.getBlobRaw(owner, repo, r.blobSha),
            });
            includedReplay.push(r);
          }
          const { headline, body } = splitCommitMessage(message);

          // 暂存分支：**按 run 唯一**（P1：共享 ref 会被并发 run 互踩），
          // 每次重建到 base（无 PR 挂靠，force 无副作用），commit 落在它上面
          const stagingRef = stagingRefForRun(runId);
          await client.ensureRef(owner, repo, stagingRef, loaded.baseSha);
          await client.updateRef(owner, repo, stagingRef, loaded.baseSha, {
            force: true,
          });

          // 重试幂等性：expectedHeadOid 钉住 base（防并发）；成功后响应丢失的重放会撞
          // "head oid 不符"——此时 imgbot tip 若已是同一 message（bot 所为）则直接采用
          let newCommitSha: string;
          try {
            newCommitSha = await commitOnBranchWithRetry(client, owner, repo, {
              branchName: stagingRef,
              headline,
              body,
              additions,
              expectedHeadOid: loaded.baseSha,
            });
          } catch (err) {
            if (
              err instanceof GithubApiError &&
              /head oid|head sha/i.test(err.message)
            ) {
              const tipSha = await client.getRefCommitSha(
                owner,
                repo,
                IMGBOT_REF,
              );
              const tip = await client.getCommitAuthor(owner, repo, tipSha);
              if (
                tip.name === BOT_NAME &&
                tip.message.trimEnd() === message.trimEnd()
              ) {
                newCommitSha = tipSha;
              } else {
                throw err;
              }
            } else if (
              err instanceof GithubApiError &&
              recoverableCommitFailure(err.status, err.message)
            ) {
              // §14.19 fail-open：GitHub 侧通道问题（payload 超限 / 边缘 499 / 504）不该
              // 判死整轮 —— 换 REST 通道交付，代价只是这个 commit 没有 Verified 徽章。
              log.warn({
                event: "commit.rest_fallback",
                msg: "graphql commit failed, falling back to REST",
                scope: "single",
                status: err.status,
                err,
              });
              await client.deleteRef(owner, repo, stagingRef).catch(() => {});
              const delivered = await deliverShardViaRest({
                client,
                env,
                runId,
                owner,
                repo,
                baseSha: loaded.baseSha,
                branch: "imgbot",
                images: optimized,
                replays: plannedReplays,
                stats: fullResults,
              });
              await backfillImageCache({
                env,
                client,
                owner,
                repo,
                installationId,
                repoFullName: params.repo,
                commitSha: delivered.commitSha,
                images: optimized,
                replays: delivered.included,
              });
              await patchRun(env, runId, { commit_sha: delivered.commitSha });
              return {
                status: "committed" as const,
                commitSha: delivered.commitSha,
                deferredFresh,
                debug,
              };
            } else {
              throw err;
            }
          }

          // P1（TOCTOU 复核）：守卫校验与 force 落地之间隔了全部 blob 写入，
          // 人类在窗口内推送/删除 imgbot 会被静默覆盖 → 落地前复核 tip 快照。
          // 已知残余：复核与 PATCH ref 之间无 CAS（REST refs 不支持），窗口极小。
          let tipNow: string | null = null;
          try {
            tipNow = await client.getRefCommitSha(owner, repo, IMGBOT_REF);
          } catch (err) {
            if (!(err instanceof GithubApiError && err.status === 404)) {
              throw err;
            }
          }
          if (tipViolatesGuard(guardTipSha, tipNow)) {
            await patchRun(env, runId, { state: "aborted_by_human" });
            return { status: "aborted" as const };
          }

          // 一次性把 imgbot 落到新 commit（等价原版 rebase 后的 force-push；
          // 目标非空 → PR 正常跟进更新，而非被自动关闭）
          await client.updateRef(owner, repo, IMGBOT_REF, newCommitSha, {
            force: true,
          });
          await client.deleteRef(owner, repo, stagingRef).catch(() => {});

          // 正向缓存回填（§7.3）：以新 commit 树里的真实 blob sha 记账
          //（产物可寻址——后续轮的重放与"base 已含"判断都靠它）
          await backfillImageCache({
            env,
            client,
            owner,
            repo,
            installationId,
            repoFullName: params.repo,
            commitSha: newCommitSha,
            images: optimized,
            replays: includedReplay,
          });

          await patchRun(env, runId, { commit_sha: newCommitSha });
          return {
            status: "committed" as const,
            commitSha: newCommitSha,
            deferredFresh,
            debug,
          };
        },
      ));

      // §14.25：`commit` 步只算计划；分片投递逐片独立成步，每片拿一个全新 isolate。
      let committed: CommitResult;
      if (planned.status !== "sharded") {
        committed = planned;
      } else {
        // 对账（cleanup 的 `planShardReconcile`）按这份计划关 PR + 删分支：先按**计划**
        // 记分支（含跳过的片），下面的 `shards` 只覆盖"实际投递了哪些"。
        plannedBranches = planned.branches;
        const delivered: CommittedShard[] = [];
        for (const [index, shard] of planned.shards.entries()) {
          if (shard.unchangedCommitSha) {
            delivered.push({
              branch: shard.branch,
              commitSha: shard.unchangedCommitSha,
              images: [],
              replays: shard.replays,
            });
            continue;
          }
          const result = await runPhase("commit", () => step.do<ShardDelivery>(
            `commit-shard-${index}`,
            STEP_CONFIG.commitShard,
            async () =>
              deliverShard({
                env,
                runId,
                installationId,
                repoFullName: params.repo,
                owner,
                repo,
                baseSha: planned.baseSha,
                index,
                shard,
              }),
          ));
          delivered.push({
            branch: result.branch,
            commitSha: result.commitSha,
            images: shard.images,
            replays: result.replays,
          });
        }

        if (delivered.length === 0) {
          committed = { status: "skipped_nochange", debug: planned.debug };
        } else {
          // B-4（§14.18）：全片都"内容已在 tip"时也**保持 committed**，不折叠成
          // `skipped_nochange`——后者会把 `plannedBranches` 清空，对账随即把这些待合并
          // 分支连同 PR 一起关掉。这里只省掉 blob 重传（真正的 200MB/轮成本），
          // PR body 照旧按本轮重放刷新（KB 级 PATCH），分支与 PR 原样保留。
          committed = {
            status: "committed",
            commitSha: delivered[0].commitSha,
            shards: delivered,
            deferredFresh: planned.deferredFresh,
            debug: planned.debug,
          };
          await patchRun(env, runId, { commit_sha: delivered[0].commitSha });
        }
      }

      commitSha = committed.commitSha ?? null;
      if (committed.shards) {
        plannedBranches = committed.shards.map((shard) => shard.branch);
      } else if (committed.status === "committed") {
        plannedBranches = ["imgbot"];
      }

      // §2.2 D20/D21：本轮"没优化成"的汇总（PR body 折叠段 + digest issue 共用一份）。
      // 不写 commit message：`parseStats` 遇到未知行会整段返回 null。
      skipSummary = buildSkipSummary(
        [
          ...batchResults.flatMap((result) => result.skipped),
          ...memorySkipped.map((item) => ({
            path: item.path,
            reason: "out_of_memory" as const,
            sizeBytes: item.sizeBytes,
          })),
        ],
        {
          noGain: scan.negativeCached,
          deferred: scan.deferred + (committed.deferredFresh ?? 0),
          beyondScanCap: loaded.beyondScanCap,
        },
      );

      /* ---------------------------------------------------------------- */
      /* ⑥ open-pr：建/更新 PR（模板逐字复刻）→ D1 pulls 记账              */
      /* ---------------------------------------------------------------- */
      if (committed.status === "committed") {
        await runPhase("pr", () => step.do("open-pr", STEP_CONFIG.openPr, async () => {
          await this.heartbeat(runId, installationId, params.repo);

          // 与 `Stats.ParseStats(commitMessage)` 等价：`[0]` = Total（§2.2）
          // D2/D17：模板只来自仓库配置，不看套餐。
          const settings = prTemplateSettings(loaded.config);
          const title = createPrTitle(settings);
          const { client } = await githubContext(env, installationId);
          const prOptions = {
            marketplaceUrl: env.MARKETPLACE_LISTING_URL,
            // D13：页脚 docs 指向自托管 `/docs/`（同一部署域名）；未配 base 时回落 README。
            docsUrl: docsUrlFromBase(env.PUBLIC_BASE_URL),
            skips: skipSummary,
            runId,
          };

          // D18：每片一个 PR（各自只统计本片文件）；单片仓/单 `imgbot` 片仍走旧路径，零变化。
          // §14.24：单个非 `imgbot` 的粘性片也在这里开 PR（不能落回 IMGBOT_REF）。
          const shards = committed.shards;
          if (shards && shards.length > 0) {
            let firstPrNumber: number | null = null;
            for (const shard of shards) {
              const prFiles = [...shard.replays, ...shard.images];
              const prSizes = sumSizes(prFiles);
              const body = createPrBody(
                buildImageStats(prFiles),
                settings,
                prOptions,
              );
              const head = `heads/${shard.branch}`;
              const existing = await client.findOpenPullByHead(
                owner,
                repo,
                head,
              );
              const prNumber = existing
                ? existing.number
                : (
                    await client.createPull(owner, repo, {
                      title,
                      body,
                      head,
                      base: loaded.baseRef,
                    })
                  ).number;
              if (existing) {
                await client.updatePullBody(owner, repo, existing.number, body);
              }

              await env.DB.prepare(PULL_UPSERT)
                .bind(
                  installationId,
                  params.repo,
                  prNumber,
                  shard.branch,
                  shard.commitSha,
                  new Date().toISOString(),
                  prSizes.beforeBytes,
                  prSizes.afterBytes,
                  prFiles.length,
                )
                .run();
              firstPrNumber ??= prNumber;
            }

            const prNumber = firstPrNumber ?? 0;
            await patchRun(env, runId, {
              state: "pr_open",
              pr_number: prNumber,
            });
            return { prNumber };
          }

          // 累积式提交下口径 = 全量（重放 + 本批），PR body 永远覆盖 PR 里的全部文件
          const prFiles = [...scan.replayed, ...optimized];
          const prSizes = sumSizes(prFiles);
          const body = createPrBody(
            buildImageStats(prFiles),
            settings,
            prOptions,
          );

          const existing = await client.findOpenPullByHead(
            owner,
            repo,
            IMGBOT_REF,
          );

          let prNumber: number;
          if (existing) {
            // §2.1：已存在 open PR → 原地更新 body（不新开 PR）
            await client.updatePullBody(owner, repo, existing.number, body);
            prNumber = existing.number;
          } else {
            const created = await client.createPull(owner, repo, {
              title,
              body,
              head: IMGBOT_REF,
              base: loaded.baseRef,
            });
            prNumber = created.number;
          }

          await env.DB.prepare(PULL_UPSERT)
            .bind(
              installationId,
              params.repo,
              prNumber,
              "imgbot",
              commitSha,
              new Date().toISOString(),
              prSizes.beforeBytes,
              prSizes.afterBytes,
              prFiles.length,
            )
            .run();

          await patchRun(env, runId, { state: "pr_open", pr_number: prNumber });
          return { prNumber };
        }));

        // §5.1：PR 开启后 run 就停在 `pr_open` —— 合并本身**不推进**任何 run 状态
        //（没有 `merged_cleanup` 这个终态：分支/PR 记录由下一轮 run 的分片对账回收，D18 P3/D23）。
        terminalState = "pr_open";
      } else {
        terminalState =
          committed.status === "aborted"
            ? "aborted_by_human"
            : committed.status;
      }

      /* ---------------------------------------------------------------- */
      /* ⑦ report-skips：每仓一条 digest issue（§2.2 D21）                 */
      /*                                                                  */
      /* 为什么不是 Check Run：check 挂在 commit 上，休眠仓（最近没有新     */
      /* commit）永远看不到；issue 常驻 Issues 列表，是唯一能覆盖"无 PR、  */
      /* 无新 commit"的仓库内渠道。结论没变就一个 API 调用都不发。          */
      /* ---------------------------------------------------------------- */
      if (committed.status !== "failed") {
        await runPhase("report", () => step.do("report-skips", STEP_CONFIG.report, async () => {
          // 上报只是可见性，绝不能让 run 变 failed。
          try {
            const exceptional = hasExceptionalSkips(skipSummary);
            const fingerprint = exceptional
              ? await sha256Hex(
                  new TextEncoder().encode(buildReportFingerprint(skipSummary)),
                )
              : "";
            const row = await env.DB.prepare(REPORT_STATE_SELECT)
              .bind(installationId, params.repo)
              .first<ReportStateRow>();
            const issueState =
              row?.report_issue_state === "open" ||
              row?.report_issue_state === "closed" ||
              row?.report_issue_state === "disabled"
                ? row.report_issue_state
                : null;
            const action = decideReportAction({
              issueNumber: row?.report_issue_number ?? null,
              issueState,
              lastFingerprint: row?.report_fingerprint ?? null,
              fingerprint,
              hasExceptional: exceptional,
            });
            if (action === "none") return;

            const { client } = await githubContext(env, installationId);
            const body = skipSummary ? renderSkipReportBody(skipSummary) : "";

            if (action === "close" && row?.report_issue_number != null) {
              try {
                await client.updateIssue(owner, repo, row.report_issue_number, {
                  state: "closed",
                });
                await saveReportState(env, installationId, params.repo, {
                  number: row.report_issue_number,
                  state: "closed",
                  fingerprint: row.report_fingerprint ?? null,
                });
              } catch (err) {
                // issue 已被维护者删掉：清掉指针，别让每轮都去 PATCH 一个 404。
                if (!(err instanceof GithubApiError && err.status === 404)) {
                  throw err;
                }
                await saveReportState(env, installationId, params.repo, {
                  number: null,
                  state: "closed",
                  fingerprint: null,
                });
              }
              return;
            }

            // create / update：编号可能已被维护者删掉（404）→ 按标题兜底找，
            // 找不到才新建；同一标题不会建出第二条。
            const publish = async (number: number): Promise<void> => {
              await client.updateIssue(owner, repo, number, {
                body,
                state: "open",
              });
              await saveReportState(env, installationId, params.repo, {
                number,
                state: "open",
                fingerprint,
              });
            };
            const create = async (): Promise<void> => {
              const created = await client.createIssue(owner, repo, {
                title: REPORT_ISSUE_TITLE,
                body,
              });
              await saveReportState(env, installationId, params.repo, {
                number: created.number,
                state: "open",
                fingerprint,
              });
            };

            if (action === "create") {
              const found = await client.findIssueByTitle(
                owner,
                repo,
                REPORT_ISSUE_TITLE,
              );
              if (found) {
                await publish(found.number);
                return;
              }
              await create();
              return;
            }

            // action === "update"
            const number = row?.report_issue_number ?? null;
            if (number !== null) {
              try {
                await publish(number);
                return;
              } catch (err) {
                if (!(err instanceof GithubApiError && err.status === 404)) {
                  throw err;
                }
                // 编号失效（issue 被删）：落到按标题兜底。
              }
            }
            const found = await client.findIssueByTitle(
              owner,
              repo,
              REPORT_ISSUE_TITLE,
            );
            if (found) {
              await publish(found.number);
              return;
            }
            await create();
          } catch (err) {
            // 410 = 该仓关了 Issues（GitHub 对 /issues 的固定答复）。记成 disabled，
            // 之后同一份异常项集合不再重试，只在集合变化时再来一次（见 report.ts）。
            if (err instanceof GithubApiError && err.status === 410) {
              const saved = hasExceptionalSkips(skipSummary)
                ? await sha256Hex(
                    new TextEncoder().encode(
                      buildReportFingerprint(skipSummary),
                    ),
                  )
                : null;
              await saveReportState(env, installationId, params.repo, {
                number: null,
                state: "disabled",
                fingerprint: saved,
              }).catch(() => {
                /* 记账失败不该影响 run */
              });
              log.warn({
                event: "report.issue_disabled",
                msg: "issues are disabled on this repository (410); digest issue marked disabled",
              });
              return;
            }
            log.warn({
              event: "report.issue_failed",
              msg: "skip report failed (non-fatal)",
              err,
            });
          }
        }));
      }
    } catch (err) {
      if (err instanceof RepoDisabledSignal) {
        // load-config 已把 runs.state / runs.error 写好（见各分支的 patchRun）；
        // 正常收尾，不记失败、不重试。D22 的 schedule 有独立终态。
        terminalState =
          err.reason === "schedule" ? "skipped_schedule" : "skipped_disabled";
      } else {
        failure = err;
        terminalState = "failed";
      }
    }

    /* ------------------------------------------------------------------ */
    /* ⑦ cleanup：清暂存 + 终态 + 释放锁（成功/跳过/失败都执行）            */
    /* ------------------------------------------------------------------ */
    try {
      await runPhase("finish", () => step.do("cleanup", STEP_CONFIG.cleanup, async () => {
        await this.heartbeat(runId, installationId, params.repo);
        await deleteStagingPrefix(env, runId);

        // D18 P3（方案 A）：分片对账。失败不影响 run —— 下一轮会再来。
        if (
          !failure &&
          (terminalState === "pr_open" || terminalState === "skipped_nochange")
        ) {
          try {
            const { client } = await githubContext(env, installationId);
            const existingBranches = await client.listRefsWithPrefix(
              owner,
              repo,
              "heads/imgbot",
            );
            const reconcile = planShardReconcile(
              existingBranches,
              plannedBranches,
            );
            for (const branch of reconcile.remove) {
              // 计划外 = 这一片已被取代或已合并：连开着的 PR 也一起关掉，
              // 否则会出现两个内容重叠的 PR（D18 P3 实测）。计划本身对
              // skipped_nochange 也是权威的（重放已计入计划），不会误伤待合并的 PR。
              const open = await client.findOpenPullByHead(
                owner,
                repo,
                `heads/${branch}`,
              );
              if (open) {
                await client
                  .closePull(owner, repo, open.number)
                  .catch(() => {});
                await env.DB.prepare(
                  "UPDATE pulls SET state = 'closed', closed_at = ? " +
                    "WHERE installation_id = ? AND repo = ? AND pr_number = ?",
                )
                  .bind(
                    new Date().toISOString(),
                    installationId,
                    params.repo,
                    open.number,
                  )
                  .run()
                  .catch(() => {});
              }
              await client
                .deleteRef(owner, repo, `heads/${branch}`)
                .catch(() => {});
            }
            if (reconcile.remove.length > 0) {
              log.info({
                event: "cleanup.reconciled",
                msg: `reconciled away ${reconcile.remove.join(", ")}`,
                branches: reconcile.remove,
              });
            }
          } catch (error) {
            log.warn({
              event: "cleanup.reconcile_failed",
              msg: "shard reconcile failed",
              err: error,
            });
          }
        }

        const summary = sumSizes(optimized);
        const patch: RunPatch = {
          state: terminalState,
          images_total: imagesTotal,
          images_optimized: optimized.length,
          bytes_before: failure ? null : summary.beforeBytes,
          bytes_after: failure ? null : summary.afterBytes,
          finished_at: new Date().toISOString(),
        };
        if (failure) patch.error = errorText(failure);
        // §14.16：内存墙丢掉的图**不留缓存**（估算路由落地后可能还能救），
        // 但必须在仪表盘可见——`runs.error` 是唯一展示位。
        if (!failure && memorySkipped.length > 0) {
          const note =
            `out_of_memory: ${memorySkipped.length} image(s) skipped: ` +
            memorySkipped.map((item) => item.path).join(", ");
          patch.error = note.slice(0, MAX_ERROR_LENGTH);
        }
        await patchRun(env, runId, patch);

        // §2.3 compressWiki：主仓 run 收尾后追加 wiki 通道（wiki run 不追加自己，防环）
        if (!params.repo.endsWith(".wiki") && loaded?.config.compressWiki) {
          await env.ROUTER.send(
            {
              run_id: crypto.randomUUID(),
              installation_id: installationId,
              repo: `${params.repo}.wiki`,
              trigger: params.trigger,
              base_ref: "",
              delivery_id: params.delivery_id,
            },
            { contentType: "json" },
          );
        }

        // 释锁并把 pending（若有）转正；陈旧调用是幂等的（§5.4）
        await this.repoLock(installationId, params.repo).finish(runId);
        return { state: terminalState };
      }));
    } catch (cleanupErr) {
      if (!failure) throw cleanupErr;
      log.error({
        event: "cleanup.failed",
        msg: `cleanup failed for ${runId} after: ${errorText(failure)}`,
        failure: errorText(failure),
        err: cleanupErr,
      });
    }

    await events.flush();

    if (failure) throw failure;
  }

  /* ---------------------------------------------------------------------- */
  /* internals                                                              */
  /* ---------------------------------------------------------------------- */

  private repoLock(installationId: number, repo: string) {
    return this.env.REPO_LOCK.getByName(`repo:${installationId}/${repo}`);
  }

  /** §5.4 续租。心跳失败不该让优化步失败（最坏情况是租约到期被 alarm 兜底）。 */
  private async heartbeat(
    runId: string,
    installationId: number,
    repo: string,
  ): Promise<void> {
    const log = createLog({ run_id: runId, repo });
    try {
      await this.repoLock(installationId, repo).heartbeat(runId);
    } catch (err) {
      log.warn({
        event: "lock.heartbeat_failed",
        msg: `heartbeat failed for ${runId} (lease may expire)`,
        err,
      });
    }
  }
}
