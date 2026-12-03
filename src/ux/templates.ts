/**
 * commit message 与 PR body 生成/解析（DESIGN.md §2.2）。
 *
 * 逐字复刻原版：
 * - `CompressImagesFunction/CommitMessage.cs`（Create/Parse）
 * - `CompressImagesFunction/CompressionResult.cs`（行格式 + PercentSaved）
 * - `OpenPrFunction/PullRequestBody.cs`（PR body 模板 + magic tags）
 * - `OpenPrFunction/Stats.cs`（commit body → ImageStat[]）
 *
 * 格式化等价于 .NET：
 * - `N2`：en-US 千分位 + 2 位小数（`1234.56` → `1,234.56`）
 * - `N0`：四舍五入（远离零）+ 千分位
 * - `0.##`：最多 2 位小数、去尾零（`20.00` → `20`）
 * - 比例行门槛用 `Math.Round` 默认的 banker's rounding（ToEven）：`4.5` → 4（不显示），
 *   `4.6` → 5（显示）
 */

import type {
  CompressionResult,
  ImageStat,
  SkippedImageInfo,
  SkipSummary,
} from "../types";

/** §2.1 / §2.2 PR 与 commit 的标题（原版 `KnownGitHubs.CommitMessageTitle`） */
export const COMMIT_MESSAGE_TITLE = "[ImgBot] Optimize images";

/** §2.2 内置 PR 标题（`prTitle` 未设置时使用） */
export const DEFAULT_PR_TITLE = COMMIT_MESSAGE_TITLE;

/** §2.2 DCO 行（D6 只替换提交者身份，文案保持原版） */
export const SIGN_OFF = "Signed-off-by: ImgBotApp <ImgBotHelp@gmail.com>";

/** §2.2 多图时 commit message 的总计行标题 */
export const TOTAL_TITLE = "*Total";

/** §2.2 magic tags（`prBody` 覆盖模板同样支持） */
export const RATIO_TAG = "{optimization_ratio}";
export const DETAILS_TAG = "{optimization_details}";
/**
 * D20：本轮"没优化成"的折叠段。默认模板在明细表后展开；自定义 `prBody` 想展示
 * 就自己放这个标签。无跳过时替换为空串 —— 无跳过的正文与上游模板逐字一致。
 */
export const SKIPS_TAG = "{skipped_details}";

/** §2.2 无统计时的兜底文案（原版末尾还补两个换行） */
export const EMPTY_BODY_MESSAGE =
  "Beep boop. Optimizing your images is my life. https://imgbot.net/ for more information.";

// D7：页脚指向本项目（品牌归属），排版结构与原版一致。
// 2026-11-17 定稿：真实仓库地址（Alanpally/image-bot-cf）。
// D13（2026-11-18）起自托管文档页在部署域名下，页脚 docs 由 `docsUrlFromBase` 按
// `PUBLIC_BASE_URL` 推导；下面这个 README 只是**推导不出来时的回落**（本地开发/未配域名）。
export const DOCS_URL = "https://github.com/Alanpally/image-bot-cf#readme";
export const REPO_URL = "https://github.com/Alanpally/image-bot-cf";
export const ISSUES_URL = "https://github.com/Alanpally/image-bot-cf/issues";
// 未上架 Marketplace（D2/D3 无付费墙）→ 指向本 App 安装/管理页，与仪表盘 installUrl 同址。
export const MARKETPLACE_URL =
  "https://github.com/apps/image-bot-cf/installations/new";

/** D13：自托管文档页路径（`public/docs/`，与仪表盘 "Documentation" 链接同址）。 */
export const DOCS_PATH = "/docs/";

/**
 * 由部署域名推导文档页 URL（D13：`/docs/` 是自托管页，PR 页脚与仪表盘指同一处）。
 *
 * 空/非 http(s) 输入返回 `null` → 调用方回落 {@link DOCS_URL}。自托管者配自己的
 * `PUBLIC_BASE_URL` 就自动指向自己的文档页，不会把读者送到本项目的 README。
 */
export function docsUrlFromBase(baseUrl?: string | null): string | null {
  const base = (baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]/i.test(base)) return null;
  return `${base}${DOCS_PATH}`;
}

/* -------------------------------------------------------------------------- */
/* .NET 格式化等价                                                             */
/* -------------------------------------------------------------------------- */

/** 在整数部分的每三位插入千分位。 */
function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * `.NET` `N2`：千分位 + 固定 2 位小数。
 * 例：`1234.56` → `"1,234.56"`，`0` → `"0.00"`。
 */
export function formatN2(value: number): string {
  if (!Number.isFinite(value)) return "0.00";
  const negative = value < 0;
  const [intPart, fracPart] = Math.abs(value).toFixed(2).split(".");
  return `${negative ? "-" : ""}${groupThousands(intPart)}.${fracPart}`;
}

/**
 * `.NET` `N0`：四舍五入（远离零）+ 千分位。
 * 例：`1234.5` → `"1,235"`。
 */
export function formatN0(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const negative = value < 0;
  const intPart = Math.abs(value).toFixed(0);
  return `${negative ? "-" : ""}${groupThousands(intPart)}`;
}

/**
 * `.NET` `0.##`：最多 2 位小数、去尾零。
 * 例：`47.37` → `"47.37"`，`24.1` → `"24.1"`，`20` → `"20"`。
 */
export function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const trimmed = Math.abs(value)
    .toFixed(2)
    .replace(/0+$/, "")
    .replace(/\.$/, "");
  return `${value < 0 ? "-" : ""}${trimmed}`;
}

/**
 * .NET `Math.Round(double)` 默认行为：banker's rounding（MidpointRounding.ToEven）。
 * 只用于 §2.2 的比例显示门槛，例：`4.5` → 4、`4.6` → 5、`5.5` → 6。
 */
export function roundHalfToEven(value: number): number {
  if (!Number.isFinite(value)) return value;
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/* -------------------------------------------------------------------------- */
/* commit message                                                              */
/* -------------------------------------------------------------------------- */

/** `CompressionResult.PercentSaved`：`(1 - after/before) * 100`。 */
export function percentSaved(result: CompressionResult): number {
  return (1 - result.sizeAfterKb / result.sizeBeforeKb) * 100;
}

/** `CompressionResult.ToString()`，只把反斜杠换成正斜杠。 */
export function formatCompressionLine(result: CompressionResult): string {
  const title = result.title.replace(/\\/g, "/");
  const before = formatN2(result.sizeBeforeKb);
  const after = formatN2(result.sizeAfterKb);
  const percent = formatPercent(percentSaved(result));
  return `${title} -- ${before}kb -> ${after}kb (${percent}%)`;
}

/**
 * 生成 commit message（`CommitMessage.Create`）。
 *
 * 结构（2 张图）：
 * ```
 * [ImgBot] Optimize images
 *
 * *Total -- …kb -> …kb (…%)
 *
 * *img/a.png -- …kb -> …kb (…%)      ← 按 PercentSaved 降序
 * *img/b.png -- …kb -> …kb (…%)
 *
 * Signed-off-by: ImgBotApp <ImgBotHelp@gmail.com>
 * ```
 * 仅 1 张图时没有 `*Total` 行；空输入返回 `""`（与原版一致）。末尾保留换行。
 */
export function createCommitMessage(
  optimizedImages: readonly CompressionResult[] | null | undefined,
): string {
  if (!optimizedImages || optimizedImages.length === 0) return "";

  let message = `${COMMIT_MESSAGE_TITLE}\n\n`;

  if (optimizedImages.length > 1) {
    let totalBefore = 0;
    let totalAfter = 0;
    for (const image of optimizedImages) {
      totalBefore += image.sizeBeforeKb;
      totalAfter += image.sizeAfterKb;
    }
    const totalPercent = (1 - totalAfter / totalBefore) * 100;
    message +=
      `${TOTAL_TITLE} -- ${formatN2(totalBefore)}kb -> ${formatN2(totalAfter)}kb ` +
      `(${formatPercent(totalPercent)}%)\n\n`;
  }

  // Array.prototype.sort 是稳定排序，与原版 OrderByDescending 一致
  const sorted = [...optimizedImages].sort(
    (a, b) => percentSaved(b) - percentSaved(a),
  );
  for (const image of sorted) {
    message += `${formatCompressionLine(image)}\n`;
  }

  message += `\n${SIGN_OFF}\n`;
  return message;
}

/** `\*?(.*) -- (.*)kb -> (.*)kb \((.*)%\)`（原版未加锚点，这里保持一致）。 */
const COMPRESSION_LINE_PATTERN = /\*?(.*) -- (.*)kb -> (.*)kb \((.*)%\)/;

/**
 * 解析 commit message（`CommitMessage.Parse`）。
 *
 * - 跳过首行（标题）、空行、`Signed-off-by:` 行、`*Total --` 行
 * - 任意一行解析失败 ⇒ 返回 `null`（原版 catch 后同样返回 null）
 * - 标题按原版正则语义去掉前导 `*`（`*img/a.png` → `img/a.png`）
 */
export function parseCommitMessage(
  commitBody: string | null | undefined,
): CompressionResult[] | null {
  try {
    if (commitBody == null) return null;

    const results: CompressionResult[] = [];
    // 与原版 `Split(new[] { '\r', '\n' })` 等价（CRLF 会切出空行，随后被跳过）
    const lines = commitBody.split(/[\r\n]/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === 0 || line.trim() === "") continue;
      if (line.startsWith("Signed-off-by:")) continue;
      if (line.startsWith("*Total --")) continue;

      const match = COMPRESSION_LINE_PATTERN.exec(line);
      if (!match) return null;

      // Convert.ToDouble(en-US)：千分位逗号需要剥离
      const sizeBeforeKb = Number(match[2].replace(/,/g, ""));
      const sizeAfterKb = Number(match[3].replace(/,/g, ""));
      if (!Number.isFinite(sizeBeforeKb) || !Number.isFinite(sizeAfterKb)) {
        return null;
      }

      results.push({
        title: match[1],
        sizeBeforeKb,
        sizeAfterKb,
      });
    }

    return results;
  } catch {
    // 原版注释：commit messages can be out of our control
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* PR body                                                                     */
/* -------------------------------------------------------------------------- */

/** `prTitle` / `prBody` 覆盖（D2：不设付费墙，全员可用）。 */
export interface PrTemplateSettings {
  prTitle?: string | null;
  prBody?: string | null;
}

/** {@link prTemplateSettings} 的输入：仓库配置里与 PR 模板相关的两个字段。 */
export interface PrTemplateConfig {
  readonly prTitle?: string | null;
  readonly prBody?: string | null;
}

/**
 * 从仓库配置取出 PR 模板覆盖（D2 / D17：模板是纯配置，与套餐无关）。
 *
 * 刻意**不接收** `env` / 账户 / 套餐信息——模板不参与任何计费判断。想按套餐决定
 * “要不要用模板”，必须先改这个签名（也就撞上 `tests/pr-template-free.test.ts`）。
 */
export function prTemplateSettings(
  config: PrTemplateConfig,
): PrTemplateSettings {
  return { prTitle: config.prTitle, prBody: config.prBody };
}

/** §2.1 PR 标题：`prTitle` 覆盖优先（空串也算覆盖，与原版 `!= null` 判断一致）。 */
export function createPrTitle(settings?: PrTemplateSettings | null): string {
  const override = settings?.prTitle;
  return override != null ? override : DEFAULT_PR_TITLE;
}

/**
 * 页脚行。`marketplaceUrl` 缺省/空串时用内置 {@link MARKETPLACE_URL}；
 * `docsUrl` 缺省/空串时用内置 {@link DOCS_URL}（README 回落）——生产由
 * `docsUrlFromBase(env.PUBLIC_BASE_URL)` 传自托管 `/docs/`。
 */
export function createFooterLine(
  marketplaceUrl?: string | null,
  docsUrl?: string | null,
): string {
  const marketplace =
    typeof marketplaceUrl === "string" && marketplaceUrl.length > 0
      ? marketplaceUrl
      : MARKETPLACE_URL;
  const docs =
    typeof docsUrl === "string" && docsUrl.length > 0 ? docsUrl : DOCS_URL;
  return (
    `[📝 docs](${docs}) | ` +
    `[:octocat: repo](${REPO_URL}) | ` +
    `[🙋🏾 issues](${ISSUES_URL}) | ` +
    `[🏪 marketplace](${marketplace})`
  );
}

/**
 * 内置模板（`PullRequestBody.BasicPr`）。
 * 注意：模板里没有空行分隔 `{optimization_details}` 与页脚——明细块自己以 `---` 结尾。
 */
function buildPrBodyTemplate(footerLine: string): string {
  return (
    "## Beep boop. Your images are optimized!\n" +
    "\n" +
    `${RATIO_TAG}\n` +
    "\n" +
    `${DETAILS_TAG}\n` +
    // 紧跟明细块：`prDetailsBlock` 已以 `---\n` 收尾，标签替换成空串时输出与
    // 上游模板逐字一致（标签本身不占一行）。
    `${SKIPS_TAG}` +
    `${footerLine}\n` +
    "\n" +
    "<i>~image-bot-cf</i>\n"
  );
}

function prDetailsBlock(imageStats: readonly ImageStat[]): string {
  let details = "<details>\n<summary>\nDetails\n</summary>\n\n";
  details += "| File | Before | After | Percent reduction |\n";
  details += "|:--|:--|:--|:--|\n";

  if (imageStats.length === 1) {
    const image = imageStats[0];
    details +=
      `| ${image.name} | ${image.before} | ${image.after} | ` +
      `${formatN2(image.percent)}% |\n`;
  } else {
    // 第 0 条统计是 Total，逐行从第 1 条打起，总计行放表尾
    for (let i = 1; i < imageStats.length; i++) {
      const image = imageStats[i];
      details +=
        `| ${image.name} | ${image.before} | ${image.after} | ` +
        `${formatN2(image.percent)}% |\n`;
    }
    details += "| | | | |\n";
    const total = imageStats[0];
    details +=
      `| **Total :** | **${total.before}** | **${total.after}** | ` +
      `**${formatN2(total.percent)}%** |\n`;
  }

  details += "</details>\n\n---\n";
  return details;
}

function replacePrMagicTags(
  imageStats: readonly ImageStat[] | null | undefined,
  prBody: string,
  skips?: SkipSummary | null,
): string {
  if (!imageStats || imageStats.length === 0) {
    return prBody
      .split(RATIO_TAG)
      .join("Your image file size has been reduced!")
      .split(DETAILS_TAG)
      .join("")
      .split(SKIPS_TAG)
      .join("");
  }

  let body = prBody;

  if (body.includes(RATIO_TAG)) {
    const ratio = imageStats[0].percent;
    let replace = "Your image file size has been reduced ";
    if (roundHalfToEven(ratio) >= 5) {
      replace += `by **${formatN0(ratio)}%** `;
    }
    replace += "🎉";
    body = body.split(RATIO_TAG).join(replace);
  }

  if (body.includes(DETAILS_TAG)) {
    body = body.split(DETAILS_TAG).join(prDetailsBlock(imageStats));
  }

  if (body.includes(SKIPS_TAG)) {
    body = body.split(SKIPS_TAG).join(renderSkipDetails(skips));
  }

  return body;
}

/**
 * D20：「未优化」折叠段。枚举文案只在这里维护，控制器/编排层不重复。
 *
 * 计数与条目分两类：异常项逐条（上限由 `buildSkipSummary` 收口），
 * `not_smaller`/延后/截断只给一行——维护者要的是"为什么没动"，不是全量清单。
 */
function renderSkipDetails(skips: SkipSummary | null | undefined): string {
  const total = skipTotal(skips);
  if (!skips || total === 0) return "";
  return (
    "<details>\n" +
    "<summary>\n" +
    `Not optimized: ${total} image${total === 1 ? "" : "s"}\n` +
    "</summary>\n" +
    "\n" +
    renderSkipContent(skips) +
    "\n</details>\n\n"
  );
}

/**
 * D21：digest issue 的正文（每仓一条，结论变了才重写）。
 *
 * 比 PR 折叠段多一段解释与"自动维护"声明；表格/计数与 PR body 共用同一份渲染。
 */
export function renderSkipReportBody(
  skips: SkipSummary | null | undefined,
): string {
  const total = skipTotal(skips);
  if (!skips || total === 0) return "";
  return (
    "Some images in this repository could not be optimized by ImageBot.\n\n" +
    renderSkipContent(skips) +
    "\nThis issue is maintained automatically: it is updated when this list " +
    "changes, and closed when every image can be optimized.\n"
  );
}

/** 折叠段/issue 共用：总条数（含未逐条列出的计数类）。 */
function skipTotal(skips: SkipSummary | null | undefined): number {
  if (!skips) return 0;
  return (
    skips.entries.length +
    skips.omitted +
    skips.noGain +
    skips.deferred +
    skips.beyondScanCap
  );
}

/** 表格 + 计数行（不含 `<details>` 外壳）。全空返回空串。 */
function renderSkipContent(skips: SkipSummary): string {
  let out = "";

  if (skips.entries.length > 0) {
    out += "| File | Reason | Size |\n";
    out += "|:--|:--|:--|\n";
    // 字符预算兜底：路径可以很长，50 条逐条打可能在极端情况下顶破 GitHub 的
    // 65,536 正文字符上限（commit 步的 60k 预算是按明细表估的，不含这一段）。
    let rows = "";
    let shown = 0;
    for (const entry of skips.entries) {
      const row =
        `| ${entry.path} | ${skipReasonCopy(entry)} | ` +
        `${entry.sizeBytes != null ? formatBytes(entry.sizeBytes) : ""} |\n`;
      if (rows.length + row.length > MAX_SKIP_BLOCK_CHARS) break;
      rows += row;
      shown += 1;
    }
    out += rows;
    const remaining = skips.entries.length - shown + skips.omitted;
    if (remaining > 0) {
      out += `\n…and ${remaining} more not shown.\n`;
    }
  }

  if (skips.noGain > 0 || skips.deferred > 0 || skips.beyondScanCap > 0) {
    // 没有表格时不要留一个前导空行（折叠段/issue 正文都会多出空白）。
    if (out.length > 0) out += "\n";
  }
  if (skips.noGain > 0) {
    out +=
      `- ${skips.noGain} image${skips.noGain === 1 ? " is" : "s are"} ` +
      "already as small as we can make them.\n";
  }
  if (skips.deferred > 0) {
    out +=
      `- ${skips.deferred} image${skips.deferred === 1 ? " is" : "s are"} ` +
      "deferred to a later run (per-run delivery budget).\n";
  }
  if (skips.beyondScanCap > 0) {
    out +=
      `- ${skips.beyondScanCap} image${skips.beyondScanCap === 1 ? " was" : "s were"} ` +
      "beyond the scan cap and were not examined.\n";
  }

  return out;
}

/** 跳过原因的人类可读文案（PR body / issue 都用英文，与上游模板一致）。 */
function skipReasonCopy(entry: SkippedImageInfo): string {
  switch (entry.reason) {
    case "too_large":
      return "too large for the inline optimizer (over 8 MP or 15 MB)";
    case "out_of_memory":
      return "exceeded the Worker memory limit";
    case "product_too_large":
      return "stays above 20 MB after optimization (over the signed-commit limit)";
    case "decode_failed":
      return "could not be decoded (corrupt or truncated file)";
    case "unsupported":
      return "unsupported format";
    case "ignored":
      return "excluded by .imgbotconfig";
    case "not_smaller":
      return "already optimally compressed";
  }
}

/** 折叠段表格的字符上限（给 GitHub 65,536 正文上限留余量）。 */
const MAX_SKIP_BLOCK_CHARS = 4_000;

/** 紧凑字节格式化（表格里用，`7.3 MB` / `812 KB`）。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** PR body 生成选项（与 `prTitle`/`prBody` 覆盖分开，不参与配置解析）。 */
export interface PrBodyOptions {
  /**
   * 覆盖内置模板页脚的 `🏪 marketplace` 链接（如已上架的 Marketplace listing）。
   * 空串/缺省 = 继续用 {@link MARKETPLACE_URL}。`prBody` 覆盖路径不受影响。
   */
  marketplaceUrl?: string | null;
  /**
   * 覆盖内置模板页脚的 `📝 docs` 链接（D13 自托管 `/docs/`）。
   * 空串/缺省 = 回落 {@link DOCS_URL}（README）。`prBody` 覆盖路径不受影响。
   */
  docsUrl?: string | null;
  /**
   * D20：本轮"没优化成"的结论。缺省/null = 不展开折叠段（无跳过的正文与上游逐字一致）。
   */
  skips?: SkipSummary | null;
  /**
   * 本轮 run_id。给了就在 body 末尾追加一行隐藏标记
   * `<!-- imgbot-run: <runId> -->`；缺省则输出与旧版逐字节一致。
   */
  runId?: string;
}

/**
 * 生成 PR body（`PullRequestBody.Generate`）。
 *
 * - 无统计：返回兜底文案 + 两个换行（若提供了 `prBody` 覆盖，仍做 magic tag 替换）
 * - 有统计：内置模板 → （可选）`prBody` 整体替换 → magic tag 替换
 */
export function createPrBody(
  imageStats: readonly ImageStat[] | null | undefined,
  settings?: PrTemplateSettings | null,
  options?: PrBodyOptions | null,
): string {
  let body =
    !imageStats || imageStats.length === 0
      ? `${EMPTY_BODY_MESSAGE}\n\n`
      : buildPrBodyTemplate(
          createFooterLine(options?.marketplaceUrl, options?.docsUrl),
        );

  if (settings?.prBody != null) {
    body = settings.prBody;
  }

  const rendered = replacePrMagicTags(imageStats, body, options?.skips);
  if (options?.runId) {
    return `${rendered}\n<!-- imgbot-run: ${options.runId} -->\n`;
  }
  return rendered;
}

/* -------------------------------------------------------------------------- */
/* commit body → ImageStat[]（OpenPrFunction/Stats.cs）                        */
/* -------------------------------------------------------------------------- */

/** `\*?(.*) -- (.*) -> (.*) \((.*)%\)`（`Stats.ParseStats`，注意没有 `kb`）。 */
const STAT_LINE_PATTERN = /\*?(.*) -- (.*) -> (.*) \((.*)%\)/;

/**
 * 把 commit body 转成 PR 明细统计（`Stats.ParseStats`）。
 * 第 0 条即 `*Total`；任意行解析失败返回 `null`。
 */
export function parseStats(
  commitBody: string | null | undefined,
): ImageStat[] | null {
  try {
    if (commitBody == null) return null;

    const imageStats: ImageStat[] = [];
    const lines = commitBody.split(/[\r\n]/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === 0 || line.trim() === "") continue;
      if (line.startsWith("Signed-off-by:")) continue;

      const match = STAT_LINE_PATTERN.exec(line);
      if (!match) return null;

      const percent = Number(match[4].replace(/,/g, ""));
      if (!Number.isFinite(percent)) return null;

      imageStats.push({
        name: match[1],
        before: match[2],
        after: match[3],
        percent,
      });
    }

    return imageStats;
  } catch {
    // 原版注释：commit messages can be out of our control
    return null;
  }
}
