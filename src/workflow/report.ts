/**
 * 每仓一条 digest issue 的**纯决策逻辑**（DESIGN.md §2.2 D21）。
 *
 * 为什么不用 Check Run：check 挂在 commit 上，休眠仓（最近没有新 commit）等于不可见；
 * 而 issue 常驻 Issues 列表，是唯一能覆盖"无 PR、无新 commit"场景的仓库内渠道。
 *
 * 状态机很小，但必须精确（否则会每天重复建/改 issue）：
 *   - 没有异常项、issue 还开着 → 关闭；
 *   - 有异常项、没有 issue → 新建；
 *   - 有异常项、issue 被关掉（我们关的，或维护者手动关的）→ 重开 + 改正文；
 *   - 有异常项、issue 开着但指纹变了 → 改正文；
 *   - 其余 → 什么都不做（一次 API 调用都不发）。
 *
 * 指纹只覆盖**异常项集合**（`path + reason`）与扫描截断数：`not_smaller`/延后这类
 * 计数每轮都会波动，进指纹会让 issue 每轮都被重写。
 */

import type { SkipSummary } from "../types";

/**
 * digest issue 的固定标题。
 *
 * 没有 label 依赖（建 label 多一次写调用、还可能撞名）：找回 issue 先读 D1 里存的编号，
 * 编号失效时按标题在 issue 列表里兜底搜索。
 */
export const REPORT_ISSUE_TITLE =
  "ImageBot report: images that could not be optimized";

/** 本轮是否存在**异常项**（需要单独解释的跳过）。 */
export function hasExceptionalSkips(skips: SkipSummary | null): boolean {
  if (!skips) return false;
  return skips.entries.length + skips.omitted + skips.beyondScanCap > 0;
}

/**
 * 异常项指纹（排序后拼接，保证同集合 = 同字符串）。
 *
 * 只含 `path + reason`、披露截断数、扫描截断数——调用方再用 `sha256Hex` 压缩成短串入库。
 * `noGain` / `deferred` 刻意不进指纹（每轮波动，会把 issue 变成每轮重写）。
 */
export function buildReportFingerprint(skips: SkipSummary | null): string {
  if (!skips) return "";
  const lines = skips.entries
    .map((entry) => `${entry.path}\u0000${entry.reason}`)
    .sort();
  if (skips.omitted > 0) lines.push(`\u0000omitted:${skips.omitted}`);
  if (skips.beyondScanCap > 0) {
    lines.push(`\u0000beyond_scan_cap:${skips.beyondScanCap}`);
  }
  return lines.join("\n");
}

export type ReportAction = "none" | "create" | "update" | "close";

export interface ReportState {
  /** D1 `repos.report_issue_number`；null = 还没有 issue。 */
  issueNumber: number | null;
  /**
   * D1 `repos.report_issue_state`；null = 未知（老库/编号失效）。
   *
   * `disabled` = 该仓关了 Issues（GitHub 对 `/issues` 返回 410）：写过一次就不再重试，
   * 直到异常项集合变化（指纹变了）才试着重开路径 —— 维护者重新启用 Issues 后，
   * 下一次跳过集合变化就会自动恢复。
   */
  issueState: "open" | "closed" | "disabled" | null;
  /** D1 `repos.report_fingerprint`（上一次写入的指纹）。 */
  lastFingerprint: string | null;
  /** 本轮指纹（`hasExceptional` 为 false 时可为空串）。 */
  fingerprint: string;
  /** 本轮是否有异常项。 */
  hasExceptional: boolean;
}

/**
 * 决定这一轮对 digest issue 做什么。
 *
 * `update` 同时承担"重开"：正文和 `state=open` 一起 PATCH，避免开着的 issue 被维护者
 * 手动关掉后永远不再更新。
 */
export function decideReportAction(state: ReportState): ReportAction {
  if (!state.hasExceptional) {
    // 没异常项：除了"还开着要关"，其余一律不发请求（`disabled` 更没有东西可关）。
    if (state.issueState === "disabled") return "none";
    return state.issueNumber !== null && state.issueState !== "closed"
      ? "close"
      : "none";
  }
  // Issues 被关掉过的仓库：只有异常项集合**变了**才再试一次（同一份结论不再撞 410）。
  if (state.issueState === "disabled") {
    return state.lastFingerprint !== null &&
      state.lastFingerprint === state.fingerprint
      ? "none"
      : "create";
  }
  if (state.issueNumber === null) return "create";
  if (state.issueState === "closed") return "update";
  if (state.lastFingerprint !== state.fingerprint) return "update";
  return "none";
}
