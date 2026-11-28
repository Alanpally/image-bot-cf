/**
 * D18 跨分片重放：从 `imgbot*` 各分片 tip 的树里解析待重放产物的 blob sha。
 *
 * 为什么单独成模块（DESIGN §14.10）：这段逻辑原先内联在 `commit` 步骤里，只能靠
 * 真仓跑（2 分钟/次 + 一次真实提交）验证，导致"重放解析"这类纯数据问题在线上
 * 盲试了四轮。抽出来之后，`ReplayGithub` 只声明用到的方法，单测注入假 client 即可
 * 秒级复现。
 *
 * 本模块只有读路径：不写 ref、不动 D1。写回（缓存回填、删分支）仍留在 workflow。
 */

import type { TreeBlob } from "../types";
import { isShardBranch } from "./logic";

/** 分片分支前缀（`matching-refs` 只需要裸前缀，不能带 `refs/`）。 */
export const SHARD_REF_PREFIX = "heads/imgbot";

/** 待重放的正向缓存行（`image_cache` 的最小投影）。 */
export interface ReplayCandidate {
  path: string;
  /** 已提交产物的 blob sha（提交成功后回填过；历史行可能是 sha256 指纹）。 */
  resultHash: string;
}

/**
 * `commit` 步骤用到的 GitHub 客户端面——`GitDataClient` 天然满足（结构化子集）。
 *
 * 只声明用到的方法，单测可以注入假实现，不必起 HTTP、不必拿 installation token。
 */
export interface ReplayGithub {
  listRefsWithPrefix(
    owner: string,
    repo: string,
    prefix: string,
  ): Promise<string[]>;
  getRefCommitSha(owner: string, repo: string, ref: string): Promise<string>;
  getCommitAuthor(
    owner: string,
    repo: string,
    sha: string,
  ): Promise<{ name: string }>;
  getTreeRecursive(
    owner: string,
    repo: string,
    sha: string,
  ): Promise<{ tree: TreeBlob[]; truncated: boolean }>;
}

/** 一个分片分支的 tip 快照。 */
export interface ShardTip {
  branch: string;
  commitSha: string;
  /** 该 tip 的整棵树：path → blob sha。 */
  tree: Map<string, string>;
  /** GitHub 截断了这棵树（>10 万条目，§9-R10）：缺路径不能判"陈旧"。 */
  truncated: boolean;
}

export interface ShardTipScan {
  /** `matching-refs` 返回的全部 ref 名（含非分片名，用于诊断/对账）。 */
  branches: string[];
  /** 只含 `imgbot` / `imgbot-<n>` 的 tip 快照。 */
  tips: ShardTip[];
  /** `imgbot` 的 tip sha（分支不存在则 null）。 */
  imgbotTipSha: string | null;
  /** 第一个 tip 作者不是 bot 的分支名（§2.1 人类改动守卫）；null = 全部正常。 */
  humanBranch: string | null;
  /** 任一分片 tip 的树被截断。 */
  truncated: boolean;
}

/**
 * 枚举 `imgbot*` 分片分支并抓取各自的 tip 树快照。
 *
 * 守卫先于读取：只要有一个分片 tip 不是 bot 所为，就返回 `humanBranch` 让调用方中止，
 * 不再继续拉别的树（人类可能正推自己的改动）。
 */
export async function scanShardTips(
  client: ReplayGithub,
  owner: string,
  repo: string,
  botName: string,
): Promise<ShardTipScan> {
  const branches = await client.listRefsWithPrefix(
    owner,
    repo,
    SHARD_REF_PREFIX,
  );
  const tips: ShardTip[] = [];
  let imgbotTipSha: string | null = null;
  let truncated = false;

  for (const branch of branches) {
    if (!isShardBranch(branch)) continue;
    const commitSha = await client.getRefCommitSha(
      owner,
      repo,
      `heads/${branch}`,
    );
    if (branch === "imgbot") imgbotTipSha = commitSha;
    const author = await client.getCommitAuthor(owner, repo, commitSha);
    if (author.name !== botName) {
      return { branches, tips, imgbotTipSha, humanBranch: branch, truncated };
    }
    const tree = await client.getTreeRecursive(owner, repo, commitSha);
    if (tree.truncated) truncated = true;
    tips.push({
      branch,
      commitSha,
      tree: new Map(tree.tree.map((blob) => [blob.path, blob.sha])),
      truncated: tree.truncated,
    });
  }

  return { branches, tips, imgbotTipSha, humanBranch: null, truncated };
}

export interface ReplayResolution<T extends ReplayCandidate> {
  /** 能解析出产物 blob 的重放（带 `blobSha`，提交时直接取它）。 */
  planned: Array<T & { blobSha: string }>;
  /** 产物不可达 = 陈旧缓存行（调用方负责删行，让下一轮重新优化）。 */
  stale: T[];
}

/**
 * 把重放候选解析成"取哪个 blob"。
 *
 * 解析顺序即契约：
 * 1. 跨所有分片 tip 建立 `path → blob sha` 查找表；**同一路径先到先得**；
 * 2. base 树里已经有产物的路径不进候选（调用方过滤，见 `commit` 步骤）；
 * 3. 任何 tip 都找不到的路径 = 陈旧缓存行。
 */
export function resolveReplays<T extends ReplayCandidate>(
  candidates: readonly T[],
  _baseTree: ReadonlyMap<string, string>,
  tips: readonly ShardTip[],
): ReplayResolution<T> {
  const mergedTip = new Map<string, string>();
  for (const tip of tips) {
    for (const [path, sha] of tip.tree) {
      if (!mergedTip.has(path)) mergedTip.set(path, sha);
    }
  }

  const planned: Array<T & { blobSha: string }> = [];
  const stale: T[] = [];
  for (const candidate of candidates) {
    const blobSha = mergedTip.get(candidate.path);
    if (blobSha === undefined) stale.push(candidate);
    else planned.push({ ...candidate, blobSha });
  }
  return { planned, stale };
}
