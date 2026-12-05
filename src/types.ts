/**
 * 共享契约 —— 各模块唯一事实来源。
 * 语义以 DESIGN.md 为准；本文件只做类型固化，禁止在此加业务逻辑。
 */

/** §5.2 / §2.4 触发来源 */
export type Trigger =
  "installation" | "push" | "schedule" | "manual" | "recovery";

/** §5.2 Queue 消息（描述符模式：禁止携带图片字节，128KB 限制） */
export interface RunDescriptor {
  run_id: string;
  installation_id: number;
  repo: string;
  trigger: Trigger;
  base_ref: string;
  base_sha?: string;
  delivery_id?: string;
  /**
   * D16：仓库是否私有（GitHub payload / 仓库列表给出时填充）。
   * 缺省 = 未知（run 期会按已知值回填 `repos.is_private`）。
   */
  private?: boolean;
}

/** §2.3 .imgbotconfig 解析结果 */
export interface RepoConfig {
  schedule: "daily" | "weekly" | "monthly" | null;
  ignoredFiles: string[];
  aggressiveCompression: boolean;
  compressWiki: boolean;
  minKBReduced: number;
  /** 单个 PR 最多装多少张图（D19）；超出则拆成多个 PR，见 §14。 */
  maxFilesPerPr: number;
  prTitle: string | null;
  prBody: string | null;
}

/** §2.2 commit 行统计；大小单位 KB（double，= bytes/1024） */
export interface CompressionResult {
  /** `*${path}` 或 `*Total` */
  title: string;
  sizeBeforeKb: number;
  sizeAfterKb: number;
}

/** §2.2 PR 明细行；before/after 为 Stats.ParseStats 保留的原文（含 `kb` 后缀，如 `163.11kb`） */
export interface ImageStat {
  name: string;
  before: string;
  after: string;
  percent: number;
}

/** §5.1 run 状态机 */
export type RunState =
  | "queued"
  | "scanning"
  | "optimizing"
  | "committing"
  | "pr_open"
  | "done"
  | "skipped_threshold"
  | "skipped_nochange"
  | "skipped_guard"
  /**
   * 单 PR 载荷超预算（>500 图 / 单文件超 GraphQL 产物上限）：**用户配置问题，不是故障**，不计 failed。
   * 收尾附 `error: pr_payload_too_large: …`（含实际数量与上限）。
   */
  | "skipped_payload"
  /**
   * 本轮直接收尾、不扫描：仪表盘停用该仓库（`repos.enabled = 0`），
   * 或 D16 私有仓库数超过当前 Marketplace 计划上限。
   */
  | "skipped_disabled"
  /**
   * D22：`.imgbotconfig` 的 `schedule` 门限未到（自动触发被挡）。
   * `runs.error = outside_schedule: <daily|weekly|monthly>`。手动触发不受此限。
   */
  | "skipped_schedule"
  | "aborted_by_human"
  | "failed";

/** §6 优化契约的跳过原因 */
export type SkipReason =
  "not_smaller" | "too_large" | "decode_failed" | "unsupported" | "ignored";

/**
 * 交付约束造成的跳过（不是 codec 的结论，由编排层判定）。
 *
 * `out_of_memory` = 步级隔离在 128MB 墙后补记；
 * `product_too_large` = 产物超过 GitHub 签名提交（GraphQL）的 20MB 上限——按产品决定
 * 不再走 REST 交付，直接跳过并在 PR 里披露（§14.23）。
 */
export type DeliverySkipReason = "out_of_memory" | "product_too_large";

/**
 * 单张"没优化成"的结论（§2.2 D20：PR body 披露给仓库维护者）。
 *
 * `out_of_memory` 不是 codec 的结论（它是步级隔离在 128MB 墙后补记的），
 * 但维护者只关心"为什么这张没被处理"，所以收敛到同一个口径。
 */
export interface SkippedImageInfo {
  path: string;
  reason: SkipReason | DeliverySkipReason;
  /** 源文件字节数（渲染 Detail 尺寸列）。 */
  sizeBytes?: number;
  /** 兜底通道诊断标签（容器工具名/错误码），仅排查用，不进 PR 正文。 */
  tool?: string;
}

/**
 * PR body "未优化"折叠段的汇总（本轮口径）。
 *
 * `entries` 只装**异常项**（大图/内存墙/解码失败/不支持），`noGain` 这类
 * "正常但没收益"的只给一行计数——大图仓可能有上千张，逐条列会撑爆正文预算。
 */
export interface SkipSummary {
  /** 异常项（已按披露上限截断）。 */
  entries: SkippedImageInfo[];
  /** 超出披露上限、未逐条列出的张数。 */
  omitted: number;
  /** 本轮"已是最优/无明显收益"的张数（含 image_cache 缓存结论）。 */
  noGain: number;
  /** 因波次预算留到下一轮的张数。 */
  deferred: number;
  /** 超出扫描上限、根本没被检查的张数。 */
  beyondScanCap: number;
}

/**
 * §6 优化契约：optimized 非空当且仅当 严格变小 且 再解码校验通过。
 * 任何异常路径都必须回到 skipped，绝不产出损坏或变大的文件。
 */
export interface OptimizeOutcome {
  path: string;
  originalSize: number;
  optimizedSize: number | null;
  optimized: Uint8Array | null;
  skipped: SkipReason | null;
}

/** Git Data API 扫描结果条目 */
export interface TreeBlob {
  path: string;
  sha: string;
  size: number;
}

/**
 * 解码中间产物。刻意不依赖 DOM 的 ImageData 全局：
 * jsquash 解码返回 { data, width, height } 形状；workerd 是否提供全局 ImageData
 * 待 §11-3 实测，如缺则在 codec init 处补一个 ~5 行 shim。
 */
export interface ImageDataLike {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

/** §6.1 按扩展名分派的编解码器集合（wasm Module 注入，见 §6.2） */
export interface CodecSet {
  png?: {
    decode: (bytes: Uint8Array) => Promise<ImageDataLike>;
    encode: (img: ImageDataLike) => Promise<Uint8Array>;
    /** aggressive 的有损候选（调色板量化 PNG24，gifenc quantize；§6.1 b 路线）。 */
    encodeLossy?: (img: ImageDataLike) => Promise<Uint8Array>;
    /** 无损重压缩候选（oxipng，字节进字节出；§6.1 PNG 无损主力）。 */
    optimizeLossless?: (bytes: Uint8Array) => Promise<Uint8Array>;
  };
  jpeg?: {
    /** P1 无损 = 元数据/段剥离（字节级），见 lane 实现 */
    stripMetadata: (bytes: Uint8Array) => Uint8Array;
    /** P2 无损 = Huffman 重优化（jpegtran -optimize wasm，§11-2）；坏输入返回 null。 */
    reoptimizeHuffman?: (bytes: Uint8Array) => Uint8Array | null;
    /** P2 有损重编码（jsquash） */
    decode?: (bytes: Uint8Array) => Promise<ImageDataLike>;
    encode?: (
      img: ImageDataLike,
      opts: { quality: number },
    ) => Promise<Uint8Array>;
  };
  svg?: {
    optimize: (svg: string) => string;
  };
  gif?: {
    /**
     * GIF 重编码（omggif 解码 + gifenc 编码；默认保色调色板 → 像素无损）。
     * P2 落地，替代原版 gifsicle（GPL-2 传染性见 LICENSES.md）。
     */
    optimize: (
      bytes: Uint8Array,
      opts: { aggressive: boolean },
    ) => Uint8Array | Promise<Uint8Array>;
  };
}

/** Worker 绑定环境（wrangler.jsonc 对应） */
export interface Env {
  DB: D1Database;
  STAGING: R2Bucket;
  ROUTER: Queue<RunDescriptor>;
  OPTIMIZE: Workflow;
  REPO_LOCK: DurableObjectNamespace<import("./do/repo-lock").RepoLock>;
  IMAGE_CONTAINER: DurableObjectNamespace<
    import("./container/image-container").ImageContainer
  >;
  /** P3 仪表盘静态资产（wrangler.jsonc `assets` 块）。 */
  ASSETS: Fetcher;
  GITHUB_APP_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  /**
   * GitHub Marketplace listing URL（可选）：listing 上线后设置，仅用于 PR 页脚的
   * `🏪 marketplace` 链接；未设置 = 直连安装页（`MARKETPLACE_URL`）。
   */
  MARKETPLACE_LISTING_URL?: string;
  /** P3 仪表盘 OAuth（App 页 OAuth credentials 生成）。 */
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /**
   * 可选：GitHub REST 基址覆盖（缺省 `https://api.github.com`）。
   * 只用于本地 e2e / GitHub Enterprise；OAuth 端点仍是 github.com。
   */
  GITHUB_API_BASE?: string;
  /** P3 仪表盘 "Install now" 直达安装页（可选；缺省前端兜底到 GitHub 安装管理页）。 */
  GITHUB_APP_SLUG?: string;
  /**
   * 对外基址（可选，如 `https://imgbot.alanpally.com`）：配了就把 OAuth
   * `redirect_uri` 钉死到 `${PUBLIC_BASE_URL}/api/auth/callback`；缺省用请求 origin。
   */
  PUBLIC_BASE_URL?: string;
  /** D10 配额：每 installation 每 UTC 日 run 上限；0/缺省 = 不限（字符串 vars）。 */
  QUOTA_DAILY_RUNS?: string;
  /** D10 配额：每 installation 可同时启用的私有仓库数上限；0/缺省 = 不限（字符串 vars）。 */
  QUOTA_PRIVATE_REPOS?: string;
  /**
   * P4 计费层开关：`marketplace` = 私有仓库上限由 GitHub Marketplace 计划决定；
   * 其他值/缺省 = 关闭（私有配额仍只看 `QUOTA_PRIVATE_REPOS`，self-host 行为）。
   */
  BILLING_MODE?: string;
  /**
   * Marketplace 计划 ID → 私有仓库上限的 JSON 映射，如 `{"123456":3,"123457":10}`。
   * 计划 ID 在 GitHub 创建 listing 时分配；值 0 = 该档不允许私有仓库。
   */
  PLAN_PRIVATE_CAPS?: string;
  /** 无有效 Marketplace 计划（未订阅/已取消/未知 plan_id）时的私有仓库上限；缺省 "0"。 */
  FREE_PRIVATE_CAP?: string;
  /**
   * 会话 token 静态加密密钥：base64(32 random bytes)，经 `wrangler secret` 设置。
   * 缺省 = 明文开发模式；配置后 `sessions.user_token` / `refresh_token` 以
   * AES-256-GCM 密文（`v1:<iv-b64>:<ct-b64>`）落库。
   */
  SESSION_ENCRYPTION_KEY?: string;
  /**
   * 运维只读端点（`/ops/*`）的 Bearer token（`wrangler secret put OPS_TOKEN`）。
   * 未配置 = 端点一律 404。
   */
  OPS_TOKEN?: string;
  /**
   * Sentry 窄口径接入（DESIGN §15）：只上报异常。缺省 = SDK 不初始化、不上报。
   * 生产用 `wrangler secret put SENTRY_DSN`，本地写 `.dev.vars`。
   */
  SENTRY_DSN?: string;
}
