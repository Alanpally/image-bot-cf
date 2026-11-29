/**
 * D18 跨分片重放（DESIGN §14.10–§14.11）——用假 client 秒级复现真仓的两次失败。
 *
 * 第一次（run `a6a59870`，PR #19）：60 图 + `maxFilesPerPr: 50` → `imgbot` 50 张、
 * `imgbot-2` 10 张。合并第一片后 debug 是 `planned:10`，但新 PR 只有 1 个文件——
 * 10 条重放全解析到了 `imgbot` 树里的 base 原图（字节相同 → 无 diff）。
 *
 * 第二次（PR #25，修复第一版引入）：分片 tip 的树里含**外片路径的旧 base 版本**，
 * 按"任一与 base 不同的版本"采信 → 把 041.png 的原图（33939B）当产物提交，
 * 等于把已优化文件静默回滚。所以判据必须是"该 blob 在 image_cache 里记过账"。
 */
import { describe, expect, it } from "vitest";

import {
  resolveReplays,
  scanShardTips,
  shardMatchesTip,
  type ReplayCandidate,
  type ReplayGithub,
  type ShardTip,
} from "../src/workflow/replay-plan";
import { planPrShards, planShardReconcile } from "../src/workflow/logic";

const BOT = "image-bot-cf[bot]";

/** 60 张图的 base 快照：`orig-*` 是原图 blob sha。 */
const paths = Array.from(
  { length: 60 },
  (_, i) => `shard-fixture/${String(i + 1).padStart(3, "0")}.png`,
);
const origSha = (i: number) => `orig-${String(i + 1).padStart(3, "0")}`;
const optSha = (i: number) => `opt-${String(i + 1).padStart(3, "0")}`;
const origSize = (i: number) => 30_000 + i;
const optSize = (i: number) => 8_000 + i;

const BASE = new Map(paths.map((path, i) => [path, origSha(i)]));

/** 分片树 = base 全量 + 本片覆盖（真实分支就是这样：分支 = base + 单 commit）。 */
function shardTree(
  from: number,
  to: number,
): Map<string, { sha: string; size: number }> {
  const tree = new Map(
    paths.map((path, i) => [path, { sha: origSha(i), size: origSize(i) }]),
  );
  for (let i = from; i < to; i += 1) {
    tree.set(paths[i], { sha: optSha(i), size: optSize(i) });
  }
  return tree;
}

const IMGBOT = shardTree(0, 50);
const IMGBOT_2 = shardTree(50, 60);

const tip = (
  branch: string,
  tree: Map<string, { sha: string; size: number }>,
): ShardTip => ({ branch, commitSha: `${branch}-sha`, tree, truncated: false });

/** 已记账产物索引：真实实现来自 `image_cache` 的 result_hash 列。 */
function recorded(...indices: number[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const i of indices) map.set(paths[i], new Set([optSha(i)]));
  return map;
}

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
      tree: [...found.tree].map(([path, blob]) => ({
        path,
        sha: blob.sha,
        size: blob.size,
      })),
    };
  }
}

/** 合并第一片后仍在等的 10 条重放（缓存行已刷成真实产物 blob sha）。 */
const REMAINING: ReplayCandidate[] = paths.slice(50).map((path, i) => ({
  path,
  resultHash: optSha(50 + i),
  afterBytes: optSize(50 + i),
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

describe("跨分片重放解析（D18 · §14.11）", () => {
  it("imgbot 50 张、imgbot-2 10 张、base 是原图 → 计划仍是 10 个文件", () => {
    const plan = resolveReplays(
      REMAINING,
      baseOf(...REMAINING),
      [tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)],
      recorded(...paths.slice(50).map((_, i) => 50 + i)),
    );

    expect(plan.stale).toEqual([]);
    expect(plan.planned).toHaveLength(10);
  });

  it("这 10 个文件解析到**产物** blob，而不是 imgbot 树里的 base 原图", () => {
    const plan = resolveReplays(
      REMAINING,
      baseOf(...REMAINING),
      [tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)],
      recorded(...paths.slice(50).map((_, i) => 50 + i)),
    );

    for (const entry of plan.planned) {
      expect(entry.blobSha).toBe(entry.resultHash);
      expect(entry.blobSha).not.toBe(BASE.get(entry.path));
    }
  });

  it("外片 tip 里是原图、缓存行说是产物 → 不采信（否则静默回滚）", () => {
    // PR #25 的真实形状：base 里 041 已是优化版，外片 imgbot-2 的树里是原图。
    const i = 40;
    const candidate: ReplayCandidate = {
      path: paths[i],
      resultHash: "opt-is-gone", // 该产物已不在任何 tip 里
      afterBytes: 4_466,
    };
    const base = new Map([[paths[i], optSha(i)]]); // base 已是产物
    const plan = resolveReplays(
      [candidate],
      base,
      [tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)],
      recorded(i),
    );

    expect(plan.planned).toEqual([]);
    expect(plan.stale).toHaveLength(1);
  });

  it("字节数对不上缓存行 → 不采信（哈希撞车/行损坏的兜底）", () => {
    const i = 51;
    const candidate: ReplayCandidate = {
      path: paths[i],
      resultHash: `opt-${String(i + 1).padStart(3, "0")}`,
      afterBytes: 4_466, // 和 IMGBOT_2 里那份 8001B 明显不符
    };
    const plan = resolveReplays(
      [candidate],
      baseOf(candidate),
      [tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)],
      recorded(i),
    );

    expect(plan.planned).toEqual([]);
    expect(plan.stale).toHaveLength(1);
  });

  it("单片仓（只有 imgbot）：本分支产物照常重放", () => {
    const single = paths.slice(0, 3).map((path, i) => ({
      path,
      resultHash: optSha(i),
      afterBytes: optSize(i),
    }));
    const plan = resolveReplays(
      single,
      baseOf(...single),
      [tip("imgbot", IMGBOT)],
      recorded(0, 1, 2),
    );

    expect(plan.planned.map((p) => p.blobSha)).toEqual(
      single.map((p) => p.resultHash),
    );
    expect(plan.stale).toEqual([]);
  });

  it("产物在两个 tip 里都不可达 → 陈旧行（交给下一轮重新优化）", () => {
    const gone: ReplayCandidate[] = [
      { path: "shard-fixture/999.png", resultHash: "opt-999", afterBytes: 100 },
    ];
    const plan = resolveReplays(
      gone,
      new Map([["shard-fixture/999.png", "orig-999"]]),
      [tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)],
      new Map([["shard-fixture/999.png", new Set(["opt-999"])]]),
    );

    expect(plan.planned).toEqual([]);
    expect(plan.stale).toEqual(gone);
  });

  it("base 已经是产物、tip 里只有原图 → 不算可重放，绝不提交原图", () => {
    const i = 55;
    const already: ReplayCandidate[] = [
      {
        path: paths[i],
        resultHash: "sha256-fingerprint-not-a-blob",
        afterBytes: 8_055,
      },
    ];
    const onlyOriginal = new Map(
      paths.map((path, k) => [path, { sha: origSha(k), size: origSize(k) }]),
    );
    const plan = resolveReplays(
      already,
      baseOf(...already),
      [tip("imgbot", onlyOriginal), tip("imgbot-2", onlyOriginal)],
      new Map([[paths[i], new Set(["sha256-fingerprint-not-a-blob"])]]),
    );

    expect(plan.planned).toEqual([]);
    expect(plan.stale).toHaveLength(1);
  });

  it("历史行（result_hash 是内容指纹）→ 回落取已记账的产物 blob", () => {
    const legacy: ReplayCandidate[] = [
      {
        path: paths[0],
        resultHash: "sha256-fingerprint-not-a-blob",
        afterBytes: optSize(0),
      },
    ];
    const plan = resolveReplays(
      legacy,
      baseOf(...legacy),
      [tip("imgbot", IMGBOT)],
      recorded(0),
    );

    expect(plan.planned.map((p) => p.blobSha)).toEqual([optSha(0)]);
  });

  it("合并第一片后再规划：1 片 10 文件，分支收敛到 imgbot（imgbot-2 才可删）", () => {
    const resolution = resolveReplays(
      REMAINING,
      baseOf(...REMAINING),
      [tip("imgbot", IMGBOT), tip("imgbot-2", IMGBOT_2)],
      recorded(...paths.slice(50).map((_, i) => 50 + i)),
    );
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

/* -------------------------------------------------------------------------- */
/* B-4：波次重传（§14.18）——内容已在 tip 就整片跳过投递                        */
/* -------------------------------------------------------------------------- */

describe("分片内容与 tip 一致（§14.18 波次重传）", () => {
  const isImagePath = (path: string) => /\.(png|jpe?g|gif|svg)$/i.test(path);
  const A = "photos/001.png";
  const B = "photos/002.png";
  /** 手工造 tip 树：path → {sha, size}（size 不参与判定）。 */
  const tipOf = (...entries: Array<[string, string]>) =>
    new Map(
      entries.map(([path, sha]) => [path, { sha, size: 1_000 }] as const),
    );
  const base = new Map([
    [A, "a-base"],
    [B, "b-base"],
  ]);

  it("overlay 与 tip 完全一致、其余图片仍是 base 版本 → true", () => {
    expect(
      shardMatchesTip({
        overlay: new Map([[A, "a-opt"]]),
        baseTree: base,
        tipTree: tipOf([A, "a-opt"], [B, "b-base"]),
        isImagePath,
      }),
    ).toBe(true);
  });

  it("overlay 的某路径 tip 里没有 → false（上一轮规划里被剔除了）", () => {
    expect(
      shardMatchesTip({
        overlay: new Map([[A, "a-opt"]]),
        baseTree: base,
        tipTree: tipOf([B, "b-base"]),
        isImagePath,
      }),
    ).toBe(false);
  });

  it("tip 里同一路径 sha 不同 → false（tip 是别的产物/原图）", () => {
    expect(
      shardMatchesTip({
        overlay: new Map([[A, "a-opt"]]),
        baseTree: base,
        tipTree: tipOf([A, "a-other"], [B, "b-base"]),
        isImagePath,
      }),
    ).toBe(false);
  });

  it("tip 里有额外**图片**且不在 base（上一轮规划残留）→ false", () => {
    expect(
      shardMatchesTip({
        overlay: new Map([[A, "a-opt"]]),
        baseTree: base,
        tipTree: tipOf([A, "a-opt"], [B, "b-base"], ["photos/003.png", "c-opt"]),
        isImagePath,
      }),
    ).toBe(false);
  });

  it("tip 里有额外**非图片**路径 → 仍 true（非图片不参与判定）", () => {
    expect(
      shardMatchesTip({
        overlay: new Map([[A, "a-opt"]]),
        baseTree: base,
        tipTree: tipOf(
          [A, "a-opt"],
          [B, "b-base"],
          ["docs/guide.md", "md-sha"],
        ),
        isImagePath,
      }),
    ).toBe(true);
  });

  it("base 里某图片在 tip 里是旧版本（base 动了）→ false，必须重建", () => {
    expect(
      shardMatchesTip({
        overlay: new Map([[A, "a-opt"]]),
        baseTree: new Map([
          [A, "a-base"],
          [B, "b-base-moved"],
        ]),
        tipTree: tipOf([A, "a-opt"], [B, "b-base"]),
        isImagePath,
      }),
    ).toBe(false);
  });

  it("空 overlay → false（空片没有跳过投递的意义）", () => {
    expect(
      shardMatchesTip({
        overlay: new Map(),
        baseTree: base,
        tipTree: tipOf([A, "a-base"], [B, "b-base"]),
        isImagePath,
      }),
    ).toBe(false);
  });
});
