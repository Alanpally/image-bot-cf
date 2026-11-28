/**
 * D18 跨分片重放（DESIGN §14.10）——用假 client 秒级复现真仓的那次失败。
 *
 * 真仓事实（run `a6a59870`，PR #19）：60 张图 + `maxFilesPerPr: 50` → `imgbot` 50 张、
 * `imgbot-2` 10 张；合并第一片后，`commit` 步骤的 debug 是
 * `{"replayed":10,"planned":10,"stale":0}` —— **计划数是对的**，但新 PR 只有 1 个文件。
 *
 * 原因：`imgbot` 的树里也有 `imgbot-2` 那 10 个路径（内容是 base 原图），
 * "同路径先到先得"让重放解析到了 base 原图 → 提交内容与 base 字节相同 → 没有 diff。
 * 所以断言不能只数"计划了几个"，必须钉住"计划解析到哪个 blob"。
 */
import { describe, expect, it } from "vitest";

import {
  resolveReplays,
  scanShardTips,
  type ReplayCandidate,
  type ReplayGithub,
  type ShardTip,
} from "../src/workflow/replay-plan";
import { planPrShards, planShardReconcile } from "../src/workflow/logic";

const BOT = "image-bot-cf[bot]";

/** 60 张图的 base 快照：`orig-*` 是原图 blob sha。 */
const BASE = new Map<string, string>(
  Array.from({ length: 60 }, (_, i) => [
    `shard-fixture/${String(i + 1).padStart(3, "0")}.png`,
    `orig-${String(i + 1).padStart(3, "0")}`,
  ]),
);

const paths = [...BASE.keys()];
const optimized = (index: number) =>
  `opt-${String(index + 1).padStart(3, "0")}`;

/** 分片树 = base 全量 + 本片覆盖（真实分支就是这样：分支 = base + 单 commit）。 */
function shardTree(from: number, to: number): Map<string, string> {
  const tree = new Map(BASE);
  for (let i = from; i < to; i += 1) tree.set(paths[i], optimized(i));
  return tree;
}

const IMGBOT = shardTree(0, 50);
const IMGBOT_2 = shardTree(50, 60);

const tip = (branch: string, tree: Map<string, string>): ShardTip => ({
  branch,
  commitSha: `${branch}-sha`,
  tree,
  truncated: false,
});

/** 假 client：只有 4 个方法，全部内存实现。 */
class FakeClient implements ReplayGithub {
  constructor(private readonly tips: ShardTip[]) {}

  async listRefsWithPrefix(): Promise<string[]> {
    // 真实 `matching-refs/heads/imgbot` 会同时返回暂存分支；解析必须自己过滤。
    return [
      ...this.tips.map((t) => t.branch),
      "imgbot-staging-abc",
      "feature/x",
    ];
  }

  async getRefCommitSha(_o: string, _r: string, ref: string): Promise<string> {
    const branch = ref.replace(/^heads\//, "");
    const found = this.tips.find((t) => t.branch === branch);
    if (!found) throw new Error(`404 ${ref}`);
    return found.commitSha;
  }

  async getCommitAuthor(): Promise<{ name: string }> {
    return { name: BOT };
  }

  async getTreeRecursive(_o: string, _r: string, sha: string) {
    const found = this.tips.find((t) => t.commitSha === sha);
    if (!found) throw new Error(`404 ${sha}`);
    return {
      truncated: found.truncated,
      tree: [...found.tree].map(([path, blobSha]) => ({
        path,
        sha: blobSha,
        size: 1,
      })),
    };
  }
}

/** 合并第一片后仍在等的 10 条重放（缓存行已刷成真实产物 blob sha）。 */
const REMAINING: ReplayCandidate[] = paths.slice(50).map((path, i) => ({
  path,
  resultHash: optimized(50 + i),
}));

const baseOf = (...candidates: ReplayCandidate[]) =>
  new Map(candidates.map((c) => [c.path, BASE.get(c.path)!] as const));

describe("scanShardTips（假 client）", () => {
  it("只收分片分支，`imgbot` tip sha 单独透出", async () => {
    const scan = await scanShardTips(
      new FakeClient([tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)]),
      "o",
      "r",
      BOT,
    );

    expect(scan.tips.map((t) => t.branch)).toEqual(["imgbot", "imgbot-2"]);
    expect(scan.branches).toContain("imgbot-staging-abc");
    expect(scan.imgbotTipSha).toBe("imgbot-sha");
    expect(scan.humanBranch).toBeNull();
  });
});

describe("跨分片重放解析（D18 · §14.10）", () => {
  it("imgbot 50 张、imgbot-2 10 张、base 是原图 → 计划仍是 10 个文件", () => {
    const plan = resolveReplays(REMAINING, baseOf(...REMAINING), [
      tip("imgbot", IMGBOT),
      tip("imgbot-2", IMGBOT_2),
    ]);

    expect(plan.stale).toEqual([]);
    expect(plan.planned).toHaveLength(10);
  });

  it("这 10 个文件解析到**产物** blob，而不是 imgbot 树里的 base 原图", () => {
    const plan = resolveReplays(REMAINING, baseOf(...REMAINING), [
      tip("imgbot", IMGBOT),
      tip("imgbot-2", IMGBOT_2),
    ]);

    // 真仓失败点：每一条都解析成了 `orig-*` → 提交内容与 base 相同 → PR 无 diff。
    for (const entry of plan.planned) {
      expect(entry.blobSha).toBe(entry.resultHash);
      expect(entry.blobSha).not.toBe(BASE.get(entry.path));
    }
  });

  it("单片仓（只有 imgbot）：本分支产物照常重放", () => {
    const single = paths.slice(0, 3).map((path, i) => ({
      path,
      resultHash: optimized(i),
    }));
    const plan = resolveReplays(single, baseOf(...single), [
      tip("imgbot", IMGBOT),
    ]);

    expect(plan.planned.map((p) => p.blobSha)).toEqual(
      single.map((p) => p.resultHash),
    );
    expect(plan.stale).toEqual([]);
  });

  it("产物在两个 tip 里都不可达 → 陈旧行（交给下一轮重新优化）", () => {
    const gone: ReplayCandidate[] = [
      { path: "shard-fixture/999.png", resultHash: "opt-999" },
    ];
    const plan = resolveReplays(
      gone,
      new Map([["shard-fixture/999.png", "orig-999"]]),
      [tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)],
    );

    expect(plan.planned).toEqual([]);
    expect(plan.stale).toEqual(gone);
  });

  it("base 已经是产物、tip 里只有原图 → 不算可重放，绝不提交原图", () => {
    const already: ReplayCandidate[] = [
      { path: paths[55], resultHash: "sha256-fingerprint-not-a-blob" },
    ];
    // 没有任何一片写过 056 的产物；result_hash 只是历史内容指纹。
    const onlyOriginal = new Map(BASE);
    const plan = resolveReplays(already, baseOf(...already), [
      tip("imgbot", onlyOriginal),
      tip("imgbot-2", onlyOriginal),
    ]);

    expect(plan.planned).toEqual([]);
    expect(plan.stale).toHaveLength(1);
  });

  it("历史行（result_hash 是内容指纹）→ 回落取 tip 里与 base 不同的版本", () => {
    const legacy: ReplayCandidate[] = [
      { path: paths[0], resultHash: "sha256-fingerprint-not-a-blob" },
    ];
    const plan = resolveReplays(legacy, baseOf(...legacy), [
      tip("imgbot", IMGBOT),
    ]);

    expect(plan.planned.map((p) => p.blobSha)).toEqual([optimized(0)]);
  });

  it("合并第一片后再规划：1 片 10 文件，分支收敛到 imgbot（imgbot-2 才可删）", () => {
    const resolution = resolveReplays(REMAINING, baseOf(...REMAINING), [
      tip("imgbot", IMGBOT),
      tip("imgbot-2", IMGBOT_2),
    ]);
    const shards = planPrShards(
      resolution.planned.map((r) => ({ path: r.path })),
      50,
    );

    expect(shards).toHaveLength(1);
    expect(shards[0].branch).toBe("imgbot");
    expect(shards[0].items).toHaveLength(10);
    // 内容已经搬到 imgbot，此时删 imgbot-2 才是安全的收敛。
    expect(
      planShardReconcile(
        ["imgbot", "imgbot-2"],
        shards.map((s) => s.branch),
      ),
    ).toEqual({ keep: ["imgbot"], remove: ["imgbot-2"] });
  });
});
