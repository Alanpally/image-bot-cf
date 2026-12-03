/**
 * cron 侧纯函数测试（DESIGN.md §2.1 / §2.3 / §2.4 / D8）。
 *
 * 覆盖：
 *  - `scheduleGate`：daily/weekly/monthly × 命中/未命中/从未跑过；
 *  - `buildRecoveredPr`：巡检重建 PR 的统计必须来自 tip commit message；
 *  - `shouldRebuildPr` / `isBotAuthor`：卡死 PR 巡检判定；
 *  - `selectSweepTargets`：巡检目标集（三源去重 + runs 的 90 天窗口）；
 *  - GitHub 列表响应解析。
 */
import { describe, expect, it } from "vitest";

import {
  SCHEDULE_PERIOD_MS,
  SWEEP_RUN_WINDOW_DAYS,
  buildRecoveredPr,
  isBotAuthor,
  parseInstallationIds,
  parseInstallationRepos,
  prOverridesFromConfig,
  resolvePullState,
  scheduleGate,
  shouldSkipForSchedule,
  stalePullNumbers,
  selectSweepTargets,
  shouldRebuildPr,
} from "../src/ingress/scheduled-logic";
import {
  COMMIT_MESSAGE_TITLE,
  createPrBody,
  parseStats,
} from "../src/ux/templates";

const NOW = Date.parse("2026-11-17T03:00:00Z");

function ago(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

// ---------------------------------------------------------------------------
// scheduleGate
// ---------------------------------------------------------------------------

// D23：pulls.state 与 GitHub 的 open 列表对账（用户在网页上 merge/close 不会回写）
describe("stalePullNumbers", () => {
  it("数据库说 open、GitHub 上已不在 open 列表 → 需要标记 closed", () => {
    expect(stalePullNumbers([1, 2, 3], [2])).toEqual([1, 3]);
  });

  it("全都在 GitHub 上还开着 → 不动", () => {
    expect(stalePullNumbers([4, 5], [5, 4, 9])).toEqual([]);
  });

  it("数据库没有 open 行 → 空；GitHub 多于数据库 → 不影响", () => {
    expect(stalePullNumbers([], [1, 2])).toEqual([]);
    expect(stalePullNumbers([7], [7, 8])).toEqual([]);
  });
});

describe("resolvePullState", () => {
  const NOW = "2026-12-03T12:00:00Z";

  it("merged_at 非空 → merged，关闭时间用合并时间", () => {
    expect(
      resolvePullState(
        {
          state: "closed",
          mergedAt: "2026-12-02T09:00:00Z",
          closedAt: "2026-12-02T09:00:01Z",
        },
        NOW,
      ),
    ).toEqual({ state: "merged", closedAt: "2026-12-02T09:00:00Z" });
  });

  it("未合并 → closed，优先用 GitHub 的 closed_at", () => {
    expect(
      resolvePullState(
        {
          state: "closed",
          mergedAt: null,
          closedAt: "2026-12-02T09:00:00Z",
        },
        NOW,
      ),
    ).toEqual({ state: "closed", closedAt: "2026-12-02T09:00:00Z" });
  });

  it("closed 但缺 closed_at → 回退本轮 now", () => {
    expect(
      resolvePullState(
        { state: "closed", mergedAt: null, closedAt: null },
        NOW,
      ),
    ).toEqual({ state: "closed", closedAt: NOW });
  });

  it("详情里又变成 open（快照过期）→ 不改写", () => {
    expect(
      resolvePullState({ state: "open", mergedAt: null, closedAt: null }, NOW),
    ).toBeNull();
  });
});

describe("scheduleGate", () => {
  it("daily：23h 前跑过 → 跳过", () => {
    expect(scheduleGate("daily", ago(23 * 3600_000), NOW)).toBe(false);
  });

  it("daily：25h 前跑过 → 放行", () => {
    expect(scheduleGate("daily", ago(25 * 3600_000), NOW)).toBe(true);
  });

  it("daily：从未跑过 → 放行", () => {
    expect(scheduleGate("daily", null, NOW)).toBe(true);
  });

  it("weekly：6 天前跑过 → 跳过", () => {
    expect(scheduleGate("weekly", ago(6 * 24 * 3600_000), NOW)).toBe(false);
  });

  it("weekly：8 天前跑过 → 放行", () => {
    expect(scheduleGate("weekly", ago(8 * 24 * 3600_000), NOW)).toBe(true);
  });

  it("weekly：从未跑过 → 放行", () => {
    expect(scheduleGate("weekly", undefined, NOW)).toBe(true);
  });

  it("monthly：29 天前跑过 → 跳过", () => {
    expect(scheduleGate("monthly", ago(29 * 24 * 3600_000), NOW)).toBe(false);
  });

  it("monthly：31 天前跑过 → 放行", () => {
    expect(scheduleGate("monthly", ago(31 * 24 * 3600_000), NOW)).toBe(true);
  });

  it("monthly：从未跑过 → 放行", () => {
    expect(scheduleGate("monthly", new Date(NOW - 1000), NOW)).toBe(false);
    expect(scheduleGate("monthly", null, NOW)).toBe(true);
  });

  it("schedule 未开启（null/未知值）→ 恒 false", () => {
    expect(scheduleGate(null, null, NOW)).toBe(false);
    expect(scheduleGate(undefined, null, NOW)).toBe(false);
    expect(scheduleGate("hourly" as unknown as "daily", null, NOW)).toBe(false);
  });

  it("lastRunAt 无法解析 → 视为从未跑过", () => {
    expect(scheduleGate("daily", "not-a-date", NOW)).toBe(true);
  });

  // D22：门限必须也拦 push（原版 Schedule.ShouldOptimizeImages 在主流程里判定）。
  describe("shouldSkipForSchedule", () => {
    it("未配 schedule → 自动触发也放行（默认「图一到就开 PR」）", () => {
      expect(shouldSkipForSchedule(null, "push", ago(1000), NOW)).toBe(false);
    });

    it("push 落在窗口内 → 挡下；窗口外 → 放行", () => {
      expect(shouldSkipForSchedule("daily", "push", ago(3600_000), NOW)).toBe(
        true,
      );
      expect(
        shouldSkipForSchedule("daily", "push", ago(25 * 3600_000), NOW),
      ).toBe(false);
    });

    it("installation 触发的首轮（无历史）→ 放行", () => {
      expect(shouldSkipForSchedule("weekly", "installation", null, NOW)).toBe(
        false,
      );
    });

    it("手动触发永远绕开门限（用户明确要求）", () => {
      expect(shouldSkipForSchedule("monthly", "manual", ago(1000), NOW)).toBe(
        false,
      );
    });

    it("定时触发同样复核（cron 侧已过一次，重复判定无害）", () => {
      expect(shouldSkipForSchedule("weekly", "schedule", ago(1000), NOW)).toBe(
        true,
      );
    });
  });

  it("周期与 D8 常量一致", () => {
    expect(SCHEDULE_PERIOD_MS.daily).toBe(24 * 3600_000);
    expect(SCHEDULE_PERIOD_MS.weekly).toBe(7 * 24 * 3600_000);
    expect(SCHEDULE_PERIOD_MS.monthly).toBe(30 * 24 * 3600_000);
  });
});

// ---------------------------------------------------------------------------
// 卡死 PR 重建内容
// ---------------------------------------------------------------------------

const MULTI_COMMIT = [
  COMMIT_MESSAGE_TITLE,
  "",
  "*Total -- 300.00kb -> 240.00kb (20%)",
  "",
  "*img/a.png -- 200.00kb -> 160.00kb (20%)",
  "*img/b.jpg -- 100.00kb -> 80.00kb (20%)",
  "",
  "Signed-off-by: ImgBotApp <ImgBotHelp@gmail.com>",
  "",
].join("\n");

const SINGLE_COMMIT = [
  COMMIT_MESSAGE_TITLE,
  "",
  "*img/a.png -- 200.00kb -> 160.00kb (20%)",
  "",
  "Signed-off-by: ImgBotApp <ImgBotHelp@gmail.com>",
  "",
].join("\n");

describe("buildRecoveredPr", () => {
  it("多图：body 与 createPrBody(parseStats(message)) 逐字一致", () => {
    const stats = parseStats(MULTI_COMMIT);
    expect(stats).not.toBeNull();

    const recovered = buildRecoveredPr(MULTI_COMMIT);
    expect(recovered).not.toBeNull();
    expect(recovered!.stats).toEqual(stats);
    expect(recovered!.title).toBe(COMMIT_MESSAGE_TITLE);
    expect(recovered!.body).toBe(createPrBody(stats));
    // 统计确实来自 commit message：Total 在 [0]，明细行保留 kb 后缀。
    expect(recovered!.stats[0]).toMatchObject({
      name: "Total",
      before: "300.00kb",
      after: "240.00kb",
      percent: 20,
    });
    expect(recovered!.body).toContain("**Total :**");
    expect(recovered!.body).toContain(
      "| img/a.png | 200.00kb | 160.00kb | 20.00% |",
    );
  });

  it("单图：走模板单图特例（无 Total 行）", () => {
    const recovered = buildRecoveredPr(SINGLE_COMMIT);
    expect(recovered).not.toBeNull();
    expect(recovered!.stats).toHaveLength(1);
    expect(recovered!.body).not.toContain("**Total :**");
    expect(recovered!.body).toContain(
      "| img/a.png | 200.00kb | 160.00kb | 20.00% |",
    );
  });

  // D13：巡检重建的 body 必须和 run 路径同款页脚，否则会把既有 PR 的
  // `/docs/` 链接"降级"回 README（正文被 cron 覆盖）。
  it("传 docsUrl 时重建出的页脚指向 /docs/，与 run 路径一致", () => {
    const docsUrl = "https://imgbot.example.com/docs/";
    const recovered = buildRecoveredPr(SINGLE_COMMIT, null, { docsUrl });
    expect(recovered).not.toBeNull();
    expect(recovered!.body).toContain(`[📝 docs](${docsUrl})`);
    expect(recovered!.body).not.toContain("[📝 docs](https://github.com/");
  });

  it("config 的 prTitle / prBody 覆盖生效（支持 magic tags）", () => {
    const overrides = prOverridesFromConfig(
      JSON.stringify({
        prTitle: "Custom title",
        prBody: "ratio={optimization_ratio}\n{optimization_details}\n",
      }),
    );
    expect(overrides).toEqual({
      prTitle: "Custom title",
      prBody: "ratio={optimization_ratio}\n{optimization_details}\n",
    });

    const recovered = buildRecoveredPr(MULTI_COMMIT, overrides);
    expect(recovered!.title).toBe("Custom title");
    expect(recovered!.body).toContain(
      "ratio=Your image file size has been reduced by **20%** 🎉",
    );
    expect(recovered!.body).toContain(
      "| img/a.png | 200.00kb | 160.00kb | 20.00% |",
    );
  });

  it("人类 commit message（无 ImgBot 统计）→ null", () => {
    expect(buildRecoveredPr("feat: add landing page")).toBeNull();
    expect(buildRecoveredPr(null)).toBeNull();
  });

  it("只有标题、没有统计行 → null（不重建空 PR）", () => {
    expect(buildRecoveredPr(COMMIT_MESSAGE_TITLE)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// shouldRebuildPr / isBotAuthor
// ---------------------------------------------------------------------------

describe("isBotAuthor", () => {
  it("GitHub App bot 身份（type=Bot / login 后缀 [bot] / 旧 ImgBotApp）", () => {
    expect(isBotAuthor({ type: "Bot", login: "image-bot-cf[bot]" })).toBe(true);
    expect(isBotAuthor({ type: "User", login: "image-bot-cf[bot]" })).toBe(
      true,
    );
    expect(isBotAuthor({ name: "image-bot-cf[bot]" })).toBe(true);
    expect(isBotAuthor({ name: "ImgBotApp" })).toBe(true);
    expect(isBotAuthor({ email: "ImgBotHelp@gmail.com" })).toBe(true);
  });

  it("人类作者 → false", () => {
    expect(
      isBotAuthor({
        name: "Ada Lovelace",
        email: "ada@example.com",
        login: "ada",
        type: "User",
      }),
    ).toBe(false);
    expect(isBotAuthor(null)).toBe(false);
  });
});

describe("shouldRebuildPr", () => {
  const base = {
    branchExists: true,
    hasOpenPull: false,
    tipAuthor: { type: "Bot", login: "image-bot-cf[bot]" },
    tipCommittedAt: "2026-11-17T02:00:00Z",
    lastClosedPrAt: "2026-11-16T00:00:00Z",
  } as const;

  it("有分支、无 open PR、tip 是 bot、比上次 closed 新 → 重建", () => {
    expect(shouldRebuildPr(base)).toBe(true);
  });

  it("没有 imgbot 分支 → 不重建", () => {
    expect(shouldRebuildPr({ ...base, branchExists: false })).toBe(false);
  });

  it("已有 open PR → 不重建", () => {
    expect(shouldRebuildPr({ ...base, hasOpenPull: true })).toBe(false);
  });

  it("tip 作者是人类 → 不重建（防误开 PR）", () => {
    expect(
      shouldRebuildPr({
        ...base,
        tipAuthor: { type: "User", login: "ada" },
      }),
    ).toBe(false);
  });

  it("分支 tip 早于最近一次 closed PR → 跳过", () => {
    expect(
      shouldRebuildPr({
        ...base,
        tipCommittedAt: "2026-11-15T00:00:00Z",
        lastClosedPrAt: "2026-11-16T00:00:00Z",
      }),
    ).toBe(false);
  });

  it("tip 与 closed PR 同一时刻 → 跳过（不严格新）", () => {
    expect(
      shouldRebuildPr({
        ...base,
        tipCommittedAt: "2026-11-16T00:00:00Z",
        lastClosedPrAt: "2026-11-16T00:00:00Z",
      }),
    ).toBe(false);
  });

  it("从未有 closed PR → 重建", () => {
    expect(shouldRebuildPr({ ...base, lastClosedPrAt: null })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// selectSweepTargets（P1 加固 #5：巡检目标集只来自 D1）
// ---------------------------------------------------------------------------

const DAY = 24 * 3600_000;

describe("selectSweepTargets", () => {
  it("空集 / 缺省来源 → []", () => {
    expect(selectSweepTargets({}, NOW)).toEqual([]);
    expect(
      selectSweepTargets({ runs: null, repos: null, pulls: null }, NOW),
    ).toEqual([]);
    expect(selectSweepTargets({ runs: [], repos: [], pulls: [] }, NOW)).toEqual(
      [],
    );
  });

  it("三源去重：同一 installation/repo 只出现一次", () => {
    const targets = selectSweepTargets(
      {
        runs: [
          { installation_id: 1, repo: "acme/site", last_run_at: ago(3600_000) },
        ],
        repos: [
          { installation_id: 1, repo: "acme/site", default_branch: "main" },
        ],
        pulls: [{ installation_id: 1, repo: "acme/site" }],
      },
      NOW,
    );

    expect(targets).toEqual([
      { installationId: 1, repo: "acme/site", defaultBranch: "main" },
    ]);
  });

  it("runs 源按 90 天窗口过滤：只有陈旧 run 的仓库被丢弃", () => {
    const targets = selectSweepTargets(
      {
        runs: [
          {
            installation_id: 1,
            repo: "acme/fresh",
            last_run_at: ago(89 * DAY),
          },
          {
            installation_id: 1,
            repo: "acme/stale",
            last_run_at: ago(91 * DAY),
          },
        ],
      },
      NOW,
    );

    expect(SWEEP_RUN_WINDOW_DAYS).toBe(90);
    expect(targets.map((t) => t.repo)).toEqual(["acme/fresh"]);
  });

  it("runs 源：恰好 90 天前仍在窗口内；时间不可解析 → 丢弃", () => {
    const targets = selectSweepTargets(
      {
        runs: [
          { installation_id: 2, repo: "acme/edge", last_run_at: ago(90 * DAY) },
          {
            installation_id: 2,
            repo: "acme/broken",
            last_run_at: "not-a-date",
          },
          { installation_id: 2, repo: "acme/missing" },
        ],
      },
      NOW,
    );

    expect(targets.map((t) => t.repo)).toEqual(["acme/edge"]);
  });

  it("repos / pulls 源不受窗口限制（碰过就永久记得）", () => {
    const targets = selectSweepTargets(
      {
        repos: [
          {
            installation_id: 3,
            repo: "acme/old-site",
            default_branch: "trunk",
          },
        ],
        pulls: [{ installation_id: 3, repo: "acme/old-docs" }],
      },
      NOW,
    );

    // defaultBranch 未知（pulls 源）→ null，交给调用方回源查询。
    expect(targets).toEqual([
      { installationId: 3, repo: "acme/old-docs", defaultBranch: null },
      { installationId: 3, repo: "acme/old-site", defaultBranch: "trunk" },
    ]);
  });

  it("不同 installation 的同名仓库是两个目标", () => {
    const targets = selectSweepTargets(
      {
        repos: [
          { installation_id: 1, repo: "acme/site", default_branch: "main" },
          { installation_id: 2, repo: "acme/site", default_branch: "main" },
        ],
      },
      NOW,
    );

    expect(targets).toEqual([
      { installationId: 1, repo: "acme/site", defaultBranch: "main" },
      { installationId: 2, repo: "acme/site", defaultBranch: "main" },
    ]);
  });

  it("defaultBranch 合并不覆盖已知值（runs 先到、repos 后到）", () => {
    const targets = selectSweepTargets(
      {
        runs: [
          { installation_id: 1, repo: "acme/site", last_run_at: ago(DAY) },
        ],
        repos: [
          { installation_id: 1, repo: "acme/site", default_branch: "main" },
          { installation_id: 1, repo: "acme/site", default_branch: "develop" },
        ],
      },
      NOW,
    );

    expect(targets).toEqual([
      { installationId: 1, repo: "acme/site", defaultBranch: "main" },
    ]);
  });

  it("非法行（缺 installation_id / 空 repo）被忽略", () => {
    const targets = selectSweepTargets(
      {
        runs: [
          { installation_id: 1, repo: "", last_run_at: ago(DAY) },
          { installation_id: 1, repo: "acme/ok", last_run_at: ago(DAY) },
        ],
        repos: [
          { installation_id: Number.NaN, repo: "acme/bad" },
          { installation_id: 1, repo: "" },
        ],
        pulls: [null as unknown as never],
      },
      NOW,
    );

    expect(targets).toEqual([
      { installationId: 1, repo: "acme/ok", defaultBranch: null },
    ]);
  });

  it("输出稳定排序（installation 升序，再按仓库名）", () => {
    const targets = selectSweepTargets(
      {
        repos: [
          { installation_id: 9, repo: "acme/b" },
          { installation_id: 2, repo: "acme/z" },
          { installation_id: 9, repo: "acme/a" },
          { installation_id: 2, repo: "acme/a" },
        ],
      },
      NOW,
    );

    expect(targets.map((t) => `${t.installationId}:${t.repo}`)).toEqual([
      "2:acme/a",
      "2:acme/z",
      "9:acme/a",
      "9:acme/b",
    ]);
  });

  it("now 无法解析 → 抛错（不静默降级成空集/无限窗口）", () => {
    expect(() =>
      selectSweepTargets(
        { pulls: [{ installation_id: 1, repo: "acme/x" }] },
        new Date("nope"),
      ),
    ).toThrow(/invalid `now`/);
  });
});

// ---------------------------------------------------------------------------
// 列表响应解析
// ---------------------------------------------------------------------------

describe("GitHub 列表响应解析", () => {
  it("parseInstallationIds 只取合法 id", () => {
    expect(
      parseInstallationIds([
        { id: 1 },
        { id: "2" },
        { id: null },
        null,
        { id: 3.5 },
      ]),
    ).toEqual([1, 2, 3.5]);
    expect(parseInstallationIds(null)).toEqual([]);
  });

  it("parseInstallationRepos 取 full_name + default_branch + private", () => {
    expect(
      parseInstallationRepos({
        total_count: 2,
        repositories: [
          { full_name: "acme/site", default_branch: "main", private: true },
          { full_name: "acme/docs", default_branch: null },
          { full_name: "" },
        ],
      }),
    ).toEqual([
      { repo: "acme/site", defaultBranch: "main", isPrivate: true },
      { repo: "acme/docs", defaultBranch: null, isPrivate: false },
    ]);
    expect(parseInstallationRepos({})).toEqual([]);
  });
});
