/**
 * §14.24 粘性分片：重放解析必须带出**产物所在的分支**。
 *
 * 多个 tip 命中同一 blob 时按分支名字典序取最小者（不依赖 tips 的传入顺序），
 * 否则同一输入可能把重放绑到不同分支，粘性装配就不再确定。
 */
import { describe, expect, it } from "vitest";

import {
  resolveReplays,
  type ReplayCandidate,
  type ShardTip,
} from "../src/workflow/replay-plan";

const candidate = (path: string, resultHash: string): ReplayCandidate => ({
  path,
  resultHash,
  afterBytes: 100,
});

const tipOf = (branch: string, entries: Array<[string, string]>): ShardTip => ({
  branch,
  commitSha: `${branch}-sha`,
  tree: new Map(
    entries.map(([path, sha]) => [path, { sha, size: 100 }] as const),
  ),
  truncated: false,
});

const base = new Map([["img/001.png", "orig-001"]]);
const recorded = new Map([["img/001.png", new Set(["opt-001", "opt-other"])]]);

describe("resolveReplays 的分支归属（§14.24）", () => {
  it("单 tip 命中：branch 就是产物所在分支", () => {
    const plan = resolveReplays(
      [candidate("img/001.png", "opt-001")],
      base,
      [tipOf("imgbot-2", [["img/001.png", "opt-001"]])],
      recorded,
    );

    expect(plan.stale).toEqual([]);
    expect(plan.planned).toHaveLength(1);
    expect(plan.planned[0]).toMatchObject({
      path: "img/001.png",
      blobSha: "opt-001",
      branch: "imgbot-2",
    });
  });

  it("两个 tip 命中同一 blob：取分支名字典序最小者（与 tips 顺序无关）", () => {
    const tips = [
      tipOf("imgbot-2", [["img/001.png", "opt-001"]]),
      tipOf("imgbot", [["img/001.png", "opt-001"]]),
    ];

    const forward = resolveReplays(
      [candidate("img/001.png", "opt-001")],
      base,
      tips,
      recorded,
    );
    const reversed = resolveReplays(
      [candidate("img/001.png", "opt-001")],
      base,
      [...tips].reverse(),
      recorded,
    );

    expect(forward.planned[0].branch).toBe("imgbot");
    expect(reversed.planned[0].branch).toBe("imgbot");
  });

  it("字典序不是自然数序：imgbot-10 小于 imgbot-2", () => {
    const plan = resolveReplays(
      [candidate("img/001.png", "opt-001")],
      base,
      [
        tipOf("imgbot-2", [["img/001.png", "opt-001"]]),
        tipOf("imgbot-10", [["img/001.png", "opt-001"]]),
      ],
      recorded,
    );

    expect(plan.planned[0].branch).toBe("imgbot-10");
  });

  it("产物不在任何 tip 里 → stale，不伪造 branch", () => {
    const missing = candidate("img/001.png", "opt-gone");
    const plan = resolveReplays(
      [missing],
      base,
      [tipOf("imgbot", [["img/001.png", "orig-001"]])],
      recorded,
    );

    expect(plan.planned).toEqual([]);
    expect(plan.stale).toEqual([missing]);
  });
});
