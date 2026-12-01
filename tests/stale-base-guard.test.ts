/**
 * R9 后半：**过期 base 守卫**。
 *
 * 背景：push 事件的 `base_sha` 来自 payload（`after`）。GitHub 手动 Redeliver 旧事件、
 * 或乱序投递会让它落后于默认分支当前 head；此时照常提交，`imgbot` 分支会建在旧树上，
 * PR 相对新 master 就是一次回滚。
 *
 * 两层断言：
 *   1. 行为：`isStaleBase()` 的判定（相等/不等/无法判定）；
 *   2. 结构：commit 步骤在**任何 ref/commit 写操作之前**调用它，并以 `skipped_guard`
 *      收尾 —— 顺序是契约的一部分，被挪到写操作之后就等于没守。
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { isStaleBase } from "../src/workflow/logic";

const read = (p: string) => readFileSync(p, "utf8");

describe("isStaleBase（R9 判据）", () => {
  it("head 已前进 → 过期", () => {
    expect(isStaleBase("a".repeat(40), "b".repeat(40))).toBe(true);
  });

  it("相同 sha → 不过期", () => {
    expect(isStaleBase("a".repeat(40), "a".repeat(40))).toBe(false);
  });

  it("缺任一侧（无法判定）→ 不拦截", () => {
    expect(isStaleBase(null, "a".repeat(40))).toBe(false);
    expect(isStaleBase("a".repeat(40), null)).toBe(false);
    expect(isStaleBase(undefined, undefined)).toBe(false);
    expect(isStaleBase("", "a".repeat(40))).toBe(false);
  });
});

describe("commit 步骤的守卫接线", () => {
  const workflow = read("src/workflow/optimize-run.ts");
  const start = workflow.indexOf('step.do<CommitPlanOutcome>(\n        "commit"');
  const end = workflow.indexOf('step.do("open-pr"');

  /** §14.25：逐片投递被拆到模块级 `deliverShard`（`commit-shard-{i}` 步骤体）。 */
  const shardFn = workflow.slice(
    workflow.indexOf("async function deliverShard("),
    workflow.indexOf("export class OptimizeRun"),
  );

  it("能在 commit 步骤里找到守卫调用", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const block = workflow.slice(start, end);
    const guardAt = block.indexOf("isStaleBase(loaded.baseSha");
    expect(guardAt).toBeGreaterThan(-1);

    // 顺序即契约：守卫必须在任何分支写操作、以及把分片计划交出去**之前**。
    for (const write of ["ensureRef(", 'return {\n              status: "sharded"']) {
      const at = block.indexOf(write);
      expect(at).toBeGreaterThan(-1);
      expect(guardAt).toBeLessThan(at);
    }
  });

  it("分片投递仍是同一条提交通道（且只在守卫之后的步骤里跑）", () => {
    // 守卫在 `commit` 步内、投递在随后的 `commit-shard-{i}` 步里 → 时间顺序天然成立。
    expect(workflow.indexOf("step.do<ShardDelivery>(")).toBeGreaterThan(start);
    expect(workflow).toContain('`commit-shard-${index}`');
    for (const write of [
      "commitOnBranchWithRetry(",
      "updateRef(",
      "recoverableCommitFailure(",
    ]) {
      expect(shardFn).toContain(write);
    }
  });

  it("守卫命中时以 skipped_guard + stale_base 收尾", () => {
    const block = workflow.slice(start, end);
    expect(block).toContain('state: "skipped_guard"');
    expect(block).toContain('error: "stale_base"');
    expect(block).toContain('return { status: "skipped_guard" as const }');
  });
});
