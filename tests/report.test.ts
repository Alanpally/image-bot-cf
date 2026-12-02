/**
 * digest issue 决策逻辑（DESIGN.md §2.2 D21）。
 *
 * 这里只测纯函数：什么时候建、什么时候改、什么时候关、以及"结论没变就不动"。
 * GitHub API 的边界在 `tests/issue-api.test.ts`。
 */
import { describe, expect, it } from "vitest";

import {
  REPORT_ISSUE_TITLE,
  buildReportFingerprint,
  decideReportAction,
  hasExceptionalSkips,
} from "../src/workflow/report";
import type { SkipSummary } from "../src/types";

function summary(patch: Partial<SkipSummary> = {}): SkipSummary {
  return {
    entries: [],
    omitted: 0,
    noGain: 0,
    deferred: 0,
    beyondScanCap: 0,
    ...patch,
  };
}

describe("hasExceptionalSkips（只有异常项才开 issue）", () => {
  it("全是 not_smaller / 延后 → 不算异常", () => {
    expect(hasExceptionalSkips(null)).toBe(false);
    expect(hasExceptionalSkips(summary({ noGain: 900, deferred: 20 }))).toBe(
      false,
    );
  });

  it("异常项、被截断的条目、扫描截断都算异常", () => {
    expect(
      hasExceptionalSkips(
        summary({
          entries: [{ path: "a.jpg", reason: "too_large" }],
        }),
      ),
    ).toBe(true);
    expect(hasExceptionalSkips(summary({ omitted: 3 }))).toBe(true);
    expect(hasExceptionalSkips(summary({ beyondScanCap: 1 }))).toBe(true);
  });
});

describe("buildReportFingerprint（只覆盖异常集合）", () => {
  it("同集合、不同顺序 → 同指纹", () => {
    const a = summary({
      entries: [
        { path: "b.jpg", reason: "too_large" },
        { path: "a.png", reason: "out_of_memory" },
      ],
    });
    const b = summary({
      entries: [
        { path: "a.png", reason: "out_of_memory" },
        { path: "b.jpg", reason: "too_large" },
      ],
    });
    expect(buildReportFingerprint(a)).toBe(buildReportFingerprint(b));
  });

  it("noGain / deferred 波动不进指纹（避免每轮重写 issue）", () => {
    const base = summary({
      entries: [{ path: "a.jpg", reason: "too_large" }],
    });
    expect(buildReportFingerprint({ ...base, noGain: 10, deferred: 5 })).toBe(
      buildReportFingerprint({ ...base, noGain: 11, deferred: 6 }),
    );
  });

  it("路径、原因、截断数变化 → 指纹变化", () => {
    const base = buildReportFingerprint(
      summary({ entries: [{ path: "a.jpg", reason: "too_large" }] }),
    );
    expect(
      buildReportFingerprint(
        summary({ entries: [{ path: "a.jpg", reason: "out_of_memory" }] }),
      ),
    ).not.toBe(base);
    expect(
      buildReportFingerprint(
        summary({ entries: [{ path: "b.jpg", reason: "too_large" }] }),
      ),
    ).not.toBe(base);
    expect(buildReportFingerprint(summary({ omitted: 1 }))).not.toBe(base);
    expect(buildReportFingerprint(summary({ beyondScanCap: 1 }))).not.toBe(
      base,
    );
  });
});

describe("decideReportAction（状态机）", () => {
  const state = (patch: Partial<Parameters<typeof decideReportAction>[0]>) => ({
    issueNumber: null as number | null,
    issueState: null as "open" | "closed" | "disabled" | null,
    lastFingerprint: null as string | null,
    fingerprint: "fp",
    hasExceptional: true,
    ...patch,
  });

  it("有异常 + 没 issue → create", () => {
    expect(decideReportAction(state({}))).toBe("create");
  });

  it("有异常 + issue 开着 + 指纹变了 → update", () => {
    expect(
      decideReportAction(
        state({ issueNumber: 7, issueState: "open", lastFingerprint: "old" }),
      ),
    ).toBe("update");
  });

  it("有异常 + issue 开着 + 指纹一致 → none（一个 API 都不发）", () => {
    expect(
      decideReportAction(
        state({ issueNumber: 7, issueState: "open", lastFingerprint: "fp" }),
      ),
    ).toBe("none");
  });

  it("有异常 + issue 被关掉 → update（重开）", () => {
    expect(
      decideReportAction(
        state({ issueNumber: 7, issueState: "closed", lastFingerprint: "fp" }),
      ),
    ).toBe("update");
  });

  it("无异常 + issue 开着 → close；没 issue → none", () => {
    expect(
      decideReportAction(
        state({ issueNumber: 7, issueState: "open", hasExceptional: false }),
      ),
    ).toBe("close");
    expect(
      decideReportAction(state({ hasExceptional: false, fingerprint: "" })),
    ).toBe("none");
  });

  // 2026-12-01：仓库关了 Issues 时 GitHub 对 /issues 返回 410。记成 disabled 后
  // 同一份异常项集合不再重试；集合变了（指纹变化）才再试一次，维护者重开 Issues 即自动恢复。
  it("disabled + 同一份指纹 → none（不再撞 410）", () => {
    expect(
      decideReportAction(
        state({ issueState: "disabled", lastFingerprint: "fp" }),
      ),
    ).toBe("none");
    expect(
      decideReportAction(
        state({ issueState: "disabled", lastFingerprint: "other" }),
      ),
    ).toBe("create");
  });

  it("disabled + 没有异常项 → none（没东西可关，也不发请求）", () => {
    expect(
      decideReportAction(
        state({ issueState: "disabled", hasExceptional: false, fingerprint: "" }),
      ),
    ).toBe("none");
  });

  it("无异常 + issue 已关 → none（不重复关）", () => {
    expect(
      decideReportAction(
        state({ issueNumber: 7, issueState: "closed", hasExceptional: false }),
      ),
    ).toBe("none");
  });
});

describe("REPORT_ISSUE_TITLE", () => {
  it("固定标题（按标题兜底找回 issue 依赖它）", () => {
    expect(REPORT_ISSUE_TITLE).toBe(
      "ImageBot report: images that could not be optimized",
    );
  });
});
