/**
 * 30 分钟巡检（`runPrPoisonSweep`）的多分片接线测试（D18 P3）。
 *
 * 纯函数（`shouldRebuildPr` / `selectSweepTargets`）已在 `scheduled.test.ts`
 * 覆盖；这里补的是此前完全没测的 I/O 编排：
 *
 *  - `listImgbotBranches` 只认 `imgbot` / `imgbot-<n>`，逐分支调用
 *    `recoverBranchPr`（每片各补一个 PR，而不是只看 `imgbot`）；
 *  - 已有 open PR 的分片跳过，缺失的分片照常补；
 *  - 人类动过 tip 的分片不碰，其余分片不受影响；
 *  - 无 `imgbot*` 分支时连 PR 列表都不查（调用预算）。
 *
 * GitHub 与 installation token 全部 mock：真实 `githubRequest` 走
 * `globalThis.fetch`，所以这里桩 fetch 并记录请求；`/app/*` 的 JWT 签名
 * 通过 mock `../src/github/auth` 绕开（测试不碰私钥/WebCrypto）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../src/types";

vi.mock("../src/github/auth", () => ({
  generateAppJwt: vi.fn(async () => "test.jwt"),
  getInstallationToken: vi.fn(async () => ({
    token: "installation-token",
    expiresAt: "2026-11-17T04:00:00Z",
  })),
}));

import { runPrPoisonSweep } from "../src/ingress/scheduled";
import { COMMIT_MESSAGE_TITLE } from "../src/ux/templates";

const NOW = new Date("2026-11-17T03:00:00Z");
const OWNER = "acme";
const REPO = "site";
const REPO_FULL = `${OWNER}/${REPO}`;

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

interface Call {
  method: string;
  url: URL;
  body: unknown;
}

interface BranchState {
  /** 该分片的 tip commit 作者；缺省 = bot。 */
  humanTip?: boolean;
  /** 该分片是否已有 open PR。 */
  hasOpenPull?: boolean;
}

/**
 * 一个只认 `acme/site` 的假 GitHub。默认状态：分支存在、无 open PR、
 * tip 是 bot、无 closed PR、根树无 `.imgbotconfig`。
 */
function fakeGithub(opts: {
  branches: string[];
  branchState?: Record<string, BranchState>;
  pullDetails?: Record<
    number,
    { state?: string; merged_at?: string | null; closed_at?: string | null }
  >;
}) {
  const calls: Call[] = [];
  const state = opts.branchState ?? {};

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    const path = url.pathname;

    // 分支枚举：matching-refs 只返回 refs/heads/imgbot*（含噪声 ref）。
    if (method === "GET" && path.endsWith("/git/matching-refs/heads/imgbot")) {
      return json([
        { ref: "refs/heads/main" },
        ...opts.branches.map((branch) => ({ ref: `refs/heads/${branch}` })),
        // 名字像但不是分片：必须被过滤掉。
        { ref: "refs/heads/imgbot-old" },
      ]);
    }

    const refMatch = /\/git\/ref\/heads\/(.+)$/.exec(path);
    if (method === "GET" && refMatch) {
      const branch = decodeURIComponent(refMatch[1]);
      if (!opts.branches.includes(branch)) return json({}, 404);
      return json({ ref: `refs/heads/${branch}` });
    }

    const commitMatch = /\/commits\/(.+)$/.exec(path);
    if (method === "GET" && commitMatch) {
      const branch = decodeURIComponent(commitMatch[1]);
      const human = state[branch]?.humanTip === true;
      return json({
        commit: {
          message: MULTI_COMMIT,
          author: human
            ? {
                name: "Ada Lovelace",
                email: "ada@example.com",
                date: "2026-11-17T02:00:00Z",
              }
            : {
                name: "image-bot-cf[bot]",
                email: "bot@users.noreply.github.com",
                date: "2026-11-17T02:00:00Z",
              },
        },
        author: human
          ? { login: "ada", type: "User" }
          : { login: "image-bot-cf[bot]", type: "Bot" },
      });
    }

    if (method === "GET" && path.endsWith("/pulls")) {
      const branch = url.searchParams.get("head")?.split(":")[1] ?? "";
      const pullState = url.searchParams.get("state");
      if (pullState === "open") {
        return json(state[branch]?.hasOpenPull ? [{ number: 42 }] : []);
      }
      // closed：没有历史 closed PR。
      return json([]);
    }

    // D23：单个 PR 详情（merged/closed 判别）。
    const pullDetail = /\/pulls\/(\d+)$/.exec(path);
    if (method === "GET" && pullDetail) {
      const number = Number(pullDetail[1]);
      return json({
        number,
        state: "closed",
        merged_at: null,
        closed_at: null,
        ...opts.pullDetails?.[number],
      });
    }

    // 根树：没有 .imgbotconfig → 用内置模板。
    if (method === "GET" && /\/git\/trees\//.test(path)) {
      return json({ tree: [{ path: "README.md", type: "blob", sha: "abc" }] });
    }

    if (method === "POST" && path.endsWith("/pulls")) {
      return json({ number: calls.length }, 201);
    }

    throw new Error(`unexpected GitHub call: ${method} ${url.href}`);
  };

  return { calls, fetchImpl };
}

interface DbUpdate {
  sql: string;
  args: unknown[];
}

/** 只提供巡检需要的 D1：repos 表里有一个有历史的仓库。 */
function sweepEnv(
  opts: {
    openPulls?: Array<{ pr_number: number }>;
    updates?: DbUpdate[];
  } = {},
): Env {
  const db = {
    prepare(sql: string) {
      return {
        bind: (...args: unknown[]) => ({
          first: async () => null,
          all: async () => ({
            results: sql.includes("SELECT pr_number FROM pulls")
              ? (opts.openPulls ?? [])
              : [],
          }),
          run: async () => {
            opts.updates?.push({ sql, args });
            return { meta: { changes: 1 } };
          },
        }),
        first: async () => null,
        all: async () => ({
          results: sql.includes("SELECT installation_id, name AS repo")
            ? [{ installation_id: 1, repo: REPO_FULL, default_branch: "main" }]
            : [],
        }),
      };
    },
  };
  return {
    DB: db,
    GITHUB_APP_ID: "1",
    GITHUB_PRIVATE_KEY: "unused-in-this-test",
    ROUTER: { send: async () => undefined },
  } as unknown as Env;
}

function createdPrHeads(calls: Call[]): string[] {
  return calls
    .filter(
      (call) => call.method === "POST" && call.url.pathname.endsWith("/pulls"),
    )
    .map((call) => (call.body as { head?: string }).head ?? "");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("runPrPoisonSweep：多分片补 PR", () => {
  it("每个 imgbot* 分支各补一个 PR，忽略 main / imgbot-old", async () => {
    const fake = fakeGithub({ branches: ["imgbot", "imgbot-2"] });
    vi.stubGlobal("fetch", fake.fetchImpl);

    await runPrPoisonSweep(sweepEnv(), NOW);

    expect(createdPrHeads(fake.calls)).toEqual(["imgbot", "imgbot-2"]);

    const posts = fake.calls.filter(
      (call) => call.method === "POST" && call.url.pathname.endsWith("/pulls"),
    );
    for (const post of posts) {
      const body = post.body as {
        head: string;
        base: string;
        title: string;
        body: string;
      };
      expect(body.base).toBe("main");
      expect(body.title).toBe(COMMIT_MESSAGE_TITLE);
      expect(body.body).toContain("**Total :**");
    }

    // 两个分片都先查了 open PR，再查 closed PR（每片 1 次）。
    const pullsLists = fake.calls.filter(
      (call) => call.method === "GET" && call.url.pathname.endsWith("/pulls"),
    );
    expect(pullsLists.map((call) => call.url.searchParams.get("head"))).toEqual(
      [
        `${OWNER}:imgbot`,
        `${OWNER}:imgbot`,
        `${OWNER}:imgbot-2`,
        `${OWNER}:imgbot-2`,
      ],
    );
  });

  it("已有 open PR 的分片跳过，缺失的分片照常补", async () => {
    const fake = fakeGithub({
      branches: ["imgbot", "imgbot-2"],
      branchState: { imgbot: { hasOpenPull: true } },
    });
    vi.stubGlobal("fetch", fake.fetchImpl);

    await runPrPoisonSweep(sweepEnv(), NOW);

    expect(createdPrHeads(fake.calls)).toEqual(["imgbot-2"]);
  });

  it("人类动过 tip 的分片不碰，其余分片不受影响", async () => {
    const fake = fakeGithub({
      branches: ["imgbot", "imgbot-2"],
      branchState: { "imgbot-2": { humanTip: true } },
    });
    vi.stubGlobal("fetch", fake.fetchImpl);

    await runPrPoisonSweep(sweepEnv(), NOW);

    expect(createdPrHeads(fake.calls)).toEqual(["imgbot"]);
  });

  it("没有 imgbot* 分支 → 不查 PR 列表、不创建 PR", async () => {
    const fake = fakeGithub({ branches: [] });
    vi.stubGlobal("fetch", fake.fetchImpl);

    await runPrPoisonSweep(sweepEnv(), NOW);

    expect(createdPrHeads(fake.calls)).toEqual([]);
    expect(
      fake.calls.filter((call) => call.url.pathname.endsWith("/pulls")),
    ).toHaveLength(0);
  });
});

describe("runPrPoisonSweep：D23 merged 回写", () => {
  it("按 merged_at 区分 merged/closed，并用 GitHub 的关闭时间", async () => {
    const updates: DbUpdate[] = [];
    const fake = fakeGithub({
      branches: [],
      pullDetails: {
        7: {
          merged_at: "2026-11-16T10:00:00Z",
          closed_at: "2026-11-16T10:00:01Z",
        },
        8: { merged_at: null, closed_at: "2026-11-17T01:00:00Z" },
      },
    });
    vi.stubGlobal("fetch", fake.fetchImpl);

    await runPrPoisonSweep(
      sweepEnv({ openPulls: [{ pr_number: 7 }, { pr_number: 8 }], updates }),
      NOW,
    );

    expect(updates).toHaveLength(2);
    expect(updates[0].sql).toContain("SET state = ?");
    expect(updates[0].sql).toContain("AND state = 'open'");
    expect(updates[0].args).toEqual([
      "merged",
      "2026-11-16T10:00:00Z",
      1,
      REPO_FULL,
      7,
    ]);
    expect(updates[1].args).toEqual([
      "closed",
      "2026-11-17T01:00:00Z",
      1,
      REPO_FULL,
      8,
    ]);
  });

  it("详情读取失败 → 保留 open，不写库（下一轮重试）", async () => {
    const updates: DbUpdate[] = [];
    const fake = fakeGithub({ branches: [] });
    const base = fake.fetchImpl;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : String(input));
        if (/\/pulls\/7$/.test(url.pathname)) {
          return new Response("boom", { status: 500 });
        }
        return base(input, init);
      },
    );

    await runPrPoisonSweep(
      sweepEnv({ openPulls: [{ pr_number: 7 }], updates }),
      NOW,
    );

    expect(updates).toHaveLength(0);
  });
});
