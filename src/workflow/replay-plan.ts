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
  /** 该行的产物字节数：用来交叉校验 tip 里那个 blob 是不是同一份产物。 */
  afterBytes: number;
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
  /** 该 tip 的整棵树：path → {blob sha, 字节数}。 */
  tree: Map<string, TipBlob>;
  /** GitHub 截断了这棵树（>10 万条目，§9-R10）：缺路径不能判"陈旧"。 */
  truncated: boolean;
}

/** 树里的一条 blob 记录（字节数用于交叉校验缓存行）。 */
export interface TipBlob {
  sha: string;
  size: number;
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
      tree: new Map(
        tree.tree.map((blob) => [
          blob.path,
          { sha: blob.sha, size: blob.size ?? 0 },
        ]),
      ),
      truncated: tree.truncated,
    });
  }

  return { branches, tips, imgbotTipSha, humanBranch: null, truncated };
}

export interface UnchangedShardCheck {
  /** 本片要写入的内容：path → 目标 blob sha（重放 = 已提交产物 sha）。 */
  overlay: ReadonlyMap<string, string>;
  /** base 树里的已扫描图片路径：path → blob sha。 */
  baseTree: ReadonlyMap<string, string>;
  /** 目标分支 tip 的整棵树。 */
  tipTree: ReadonlyMap<string, TipBlob>;
  /** 是否图片路径（tip 里的额外文件只对图片严格要求）。 */
  isImagePath: (path: string) => boolean;
}

/**
 * B-4（§14.18 波次重传）：本片内容是否**已经原样躺在目标分支 tip 里**。
 *
 * 场景：多分片交付时上一波的 20 个 PR 还没合并，下一轮会把 `imgbot*` tip 里已有的
 * 产物全量重传一遍（GraphQL additions / REST createBlob，约 200MB/轮）。判据对了就能
 * 整片跳过投递。**只对纯重放片生效**（`images.length === 0`）：重放条目的 blob sha 已知
 * （`replay.blobSha`），无需为新鲜产物计算 git blob sha。
 *
 * 判据（顺序即契约）：
 * 1. `overlay.size === 0` → `false`（空片没有"跳过"的意义）。
 * 2. 每个 overlay 的 `path → sha` 必须在 `tipTree` 里存在且 sha 相同。
 * 3. `tipTree` 里每个 `isImagePath` 命中、且不在 overlay 里的路径，其 sha 必须等于
 *    `baseTree` 里的 sha（否则说明 tip 还带着上一轮规划、或 base 已经变了的文件 → 必须重建）。
 * 4. 全部满足才 `true`。非图片路径不参与判定（分支是从 base 建的，非图片文件我们从不写）。
 */
export function shardMatchesTip(check: UnchangedShardCheck): boolean {
  const { overlay, baseTree, tipTree, isImagePath } = check;
  if (overlay.size === 0) return false;

  // 2. 本片要写的内容必须已经在 tip 里（且是同一个 blob）。
  for (const [path, sha] of overlay) {
    if (tipTree.get(path)?.sha !== sha) return false;
  }

  // 3. tip 里其余的图片必须是 base 的版本：否则 tip 还带着上一轮规划、或 base 已变。
  for (const [path, blob] of tipTree) {
    if (!isImagePath(path)) continue;
    if (overlay.has(path)) continue;
    if (blob.sha !== baseTree.get(path)) return false;
  }

  return true;
}

export interface ReplayResolution<T extends ReplayCandidate> {
  /** 能解析出产物 blob 的重放（带 `blobSha`/`branch`，提交时固定回原分片）。 */
  planned: Array<T & { blobSha: string; branch: string }>;
  /** 产物不可达 = 陈旧缓存行（调用方负责删行，让下一轮重新优化）。 */
  stale: T[];
}

/**
 * 把重放候选解析成"取哪个 blob"。
 *
 * **铁律：只提交"能证明是我们自己产物"的 blob。** 分片分支的树都是 `base + 本片 commit`
 * 的全量树，外人（外片）的路径在这棵树里是**该分支创建时的 base 版本**——可能是更旧的、
 * 甚至未优化的原图。所以"与 base 不同"根本不是"是优化产物"的证明（实测踩过：把 04x 的
 * 原图当产物提交进 PR，等于静默回滚，§14.11）。
 *
 * 判据（顺序即契约）：
 * 1. 该 path 的**已记账产物集合** = `image_cache` 里所有 `result_hash`（按 path 分组）；
 * 2. 候选 blob 必须：`≠ base 里的内容` **且** 属于该集合 **且** 字节数与缓存行一致
 *    （`size`/`afterBytes` 任一未知则跳过该条校验）；
 * 3. 优先取恰好等于 `candidate.resultHash` 的那个 tip（缓存行最权威）；
 * 4. 否则取任一满足上述条件的已记账产物（历史行 `result_hash` 还是内容指纹时走这条）；
 * 5. 都不满足 → 陈旧：绝不拿原图凑数，由调用方删行、下一轮从 base 重新优化。
 */
export function resolveReplays<T extends ReplayCandidate>(
  candidates: readonly T[],
  baseTree: ReadonlyMap<string, string>,
  tips: readonly ShardTip[],
  ownArtifacts: ReadonlyMap<string, ReadonlySet<string>>,
): ReplayResolution<T> {
  const planned: Array<T & { blobSha: string; branch: string }> = [];
  const stale: T[] = [];

  // §14.24：多个 tip 命中同一 blob 时按分支名字典序取最小者，保证确定性
  //（不依赖调用方传入的 tips 顺序）。
  const orderedTips = [...tips].sort((a, b) =>
    a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0,
  );

  for (const candidate of candidates) {
    const baseSha = baseTree.get(candidate.path);
    const recorded = ownArtifacts.get(candidate.path);
    const proven = (blob: TipBlob | undefined): blob is TipBlob => {
      if (blob === undefined) return false;
      if (blob.sha === baseSha) return false; // base 已经是它 → 没必要重放
      if (!recorded?.has(blob.sha)) return false; // 不是我们记账过的产物
      if (blob.size > 0 && candidate.afterBytes > 0) {
        return blob.size === candidate.afterBytes;
      }
      return true;
    };

    let picked: TipBlob | undefined;
    let pickedBranch: string | undefined;
    for (const tip of orderedTips) {
      const blob = tip.tree.get(candidate.path);
      if (blob?.sha === candidate.resultHash && proven(blob)) {
        picked = blob;
        pickedBranch = tip.branch;
        break;
      }
    }
    if (picked === undefined) {
      for (const tip of orderedTips) {
        const blob = tip.tree.get(candidate.path);
        if (proven(blob)) {
          picked = blob;
          pickedBranch = tip.branch;
          break;
        }
      }
    }

    if (picked === undefined || pickedBranch === undefined)
      stale.push(candidate);
    else
      planned.push({ ...candidate, blobSha: picked.sha, branch: pickedBranch });
  }

  return { planned, stale };
}
