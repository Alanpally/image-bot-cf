/**
 * 仪表盘 REST API 测试（DESIGN.md §10 / §5.2 / §5.4 / §7.1）。
 *
 * 全部外部依赖注入：GitHub fetch、`requireUser`、内存 D1、内存 RepoLock。
 * 覆盖路由分派（含未命中返回 null）、401 守卫、D1 聚合拼装、手动触发的
 * 可见性校验与 RunDescriptor 形状、settings UPSERT 参数、stats 数字。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handleApiRoute,
  type ApiDeps,
  type RepoStats,
  type ReposApiEntry,
  type RepoSettings,
} from "../src/dashboard/api";
import type { SessionUser } from "../src/dashboard/auth";
import type { Env, RunDescriptor } from "../src/types";

/* -------------------------------------------------------------------------- */
/* 夹具：内存 D1                                                               */
/* -------------------------------------------------------------------------- */

interface RunsSeed {
  run_id: string;
  installation_id: number;
  repo: string;
  trigger: string;
  state: string;
  images_optimized?: number | null;
  bytes_before?: number | null;
  bytes_after?: number | null;
  pr_number?: number | null;
  created_at: string;
  finished_at?: string | null;
  error?: string | null;
}

interface PullsSeed {
  installation_id: number;
  repo: string;
  pr_number: number;
  branch?: string | null;
  state?: string | null;
  opened_at?: string | null;
  closed_at?: string | null;
  bytes_before?: number | null;
  bytes_after?: number | null;
  images?: number | null;
}

interface ReposSeed {
  installation_id: number;
  name: string;
  enabled?: number;
}

/** `image_cache` 行（只关心 path / result_hash，用于去重计数）。 */
interface ImageCacheSeed {
  installation_id: number;
  repo: string;
  path: string;
  result_hash?: string | null;
}

/** `run_events` 行（decision 的 reason 分布）。 */
interface RunEventSeed {
  run_id: string;
  ts: string;
  event: string;
  reason?: string | null;
}

interface SettingsSeed {
  installation_id: number;
  repo: string;
  key: string;
  value: string | null;
}

interface SessionSeed {
  session_id: string;
  user_login?: string;
  user_id?: number | null;
  user_token?: string;
  refresh_token?: string | null;
  token_expires_at?: string | null;
  expires_at?: string | null;
}

/** D16：Marketplace 购买行（`marketplace_purchases`）。 */
interface MarketplacePurchaseSeed {
  account_id: number;
  account_login?: string | null;
  plan_id: number;
  plan_name?: string | null;
  state?: string;
}

interface Seed {
  runs?: RunsSeed[];
  pulls?: PullsSeed[];
  repos?: ReposSeed[];
  settings?: SettingsSeed[];
  /** `image_cache` 行（已优化图片计数）。 */
  imageCache?: ImageCacheSeed[];
  /** `run_events` 行（decision reason 分布）。 */
  runEvents?: RunEventSeed[];
  /** 会话行（401 清理断言 / 真实 requireUser 的刷新链路）。 */
  sessions?: SessionSeed[];
  /** Marketplace 购买行（D16 计划解析）。 */
  marketplacePurchases?: MarketplacePurchaseSeed[];
}

type Row = Record<string, unknown>;

class FakeStatement {
  #args: unknown[] = [];

  constructor(
    readonly db: FakeD1,
    readonly sql: string,
  ) {}

  bind(...args: unknown[]): FakeStatement {
    this.#args = args;
    return this;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.query(this.sql, this.#args) as unknown as T[] };
  }

  async first<T>(): Promise<T | null> {
    const rows = this.db.query(this.sql, this.#args);
    return (rows[0] ?? null) as T | null;
  }

  async run(): Promise<{ success: true }> {
    this.db.execute(this.sql, this.#args);
    return { success: true };
  }
}

const byCreatedDesc = (a: { created_at: string }, b: { created_at: string }) =>
  b.created_at.localeCompare(a.created_at);

class FakeD1 {
  runs: RunsSeed[];
  pulls: PullsSeed[];
  repos: ReposSeed[];
  settings: SettingsSeed[];
  imageCache: ImageCacheSeed[];
  runEvents: RunEventSeed[];
  sessions: SessionSeed[];
  marketplacePurchases: MarketplacePurchaseSeed[];
  /** 记录全部写语句，供 UPSERT 参数断言。 */
  executed: Array<{ sql: string; args: unknown[] }> = [];

  constructor(seed: Seed = {}) {
    this.runs = [...(seed.runs ?? [])];
    this.pulls = [...(seed.pulls ?? [])];
    this.repos = [...(seed.repos ?? [])];
    this.settings = [...(seed.settings ?? [])];
    this.imageCache = [...(seed.imageCache ?? [])];
    this.runEvents = [...(seed.runEvents ?? [])];
    this.sessions = [...(seed.sessions ?? [])];
    this.marketplacePurchases = [...(seed.marketplacePurchases ?? [])];
  }

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  query(sql: string, args: unknown[]): Row[] {
    const norm = sql.replace(/\s+/g, " ").trim();

    if (norm.startsWith("SELECT finished_at FROM runs")) {
      const [installationId, repo] = args as [number, string];
      const rows = this.runs
        .filter(
          (row) =>
            row.installation_id === installationId &&
            row.repo === repo &&
            row.trigger === "manual" &&
            row.finished_at != null,
        )
        .sort((a, b) =>
          String(b.finished_at).localeCompare(String(a.finished_at)),
        );
      return rows.length > 0 ? [{ finished_at: rows[0].finished_at }] : [];
    }

    if (norm.startsWith("SELECT COUNT(*) AS run_count")) {
      const [installationId, repo] = args as [number, string];
      const rows = this.runs.filter(
        (row) => row.installation_id === installationId && row.repo === repo,
      );
      return [
        {
          run_count: rows.length,
          bytes_before: rows.reduce(
            (sum, row) => sum + (row.bytes_before ?? 0),
            0,
          ),
          bytes_after: rows.reduce(
            (sum, row) => sum + (row.bytes_after ?? 0),
            0,
          ),
        },
      ];
    }

    if (norm.startsWith("SELECT run_id, state, trigger")) {
      const [installationId, repo, limit] = args as [number, string, number];
      return this.runs
        .filter(
          (row) => row.installation_id === installationId && row.repo === repo,
        )
        .sort(byCreatedDesc)
        .slice(0, Number(limit))
        .map((row) => ({
          run_id: row.run_id,
          state: row.state,
          trigger: row.trigger,
          images_optimized: row.images_optimized ?? null,
          bytes_before: row.bytes_before ?? null,
          bytes_after: row.bytes_after ?? null,
          created_at: row.created_at,
          finished_at: row.finished_at ?? null,
          pr_number: row.pr_number ?? null,
          error: row.error ?? null,
        }));
    }

    // 窗口函数的 JS 仿真：每个 repo 取 created_at 最新的一行（rn = 1）。
    if (norm.startsWith("SELECT repo, created_at, state")) {
      const [installationId] = args as [number];
      const rows = this.runs
        .filter((row) => row.installation_id === installationId)
        .sort(byCreatedDesc);
      const seen = new Set<string>();
      const out: Row[] = [];
      for (const row of rows) {
        if (seen.has(row.repo)) continue;
        seen.add(row.repo);
        out.push({
          repo: row.repo,
          created_at: row.created_at,
          state: row.state,
          images_optimized: row.images_optimized ?? null,
          bytes_before: row.bytes_before ?? null,
          bytes_after: row.bytes_after ?? null,
          error: row.error ?? null,
        });
      }
      return out;
    }

    // SUM(COALESCE(bytes_before, 0) - COALESCE(bytes_after, 0)) GROUP BY repo
    if (norm.startsWith("SELECT repo, SUM(COALESCE(bytes_before, 0)")) {
      const [installationId] = args as [number];
      const sums = new Map<string, number>();
      for (const row of this.runs) {
        if (row.installation_id !== installationId) continue;
        const saved = (row.bytes_before ?? 0) - (row.bytes_after ?? 0);
        sums.set(row.repo, (sums.get(row.repo) ?? 0) + saved);
      }
      return [...sums].map(([repo, saved]) => ({ repo, saved }));
    }

    if (norm.startsWith("SELECT repo, COUNT(*) AS pr_count")) {
      const [installationId] = args as [number];
      const counts = new Map<string, number>();
      for (const row of this.pulls) {
        if (row.installation_id !== installationId) continue;
        counts.set(row.repo, (counts.get(row.repo) ?? 0) + 1);
      }
      return [...counts].map(([repo, pr_count]) => ({ repo, pr_count }));
    }

    // installation 级 PR 接受率 / merged 节省量（GROUP BY repo）。
    if (
      norm.includes("AS merged_pulls") &&
      norm.includes("AS closed_pulls") &&
      norm.includes("GROUP BY repo")
    ) {
      const [installationId] = args as [number];
      const byRepo = new Map<
        string,
        { merged: number; closed: number; saved: number }
      >();
      for (const row of this.pulls) {
        if (row.installation_id !== installationId) continue;
        const entry = byRepo.get(row.repo) ?? {
          merged: 0,
          closed: 0,
          saved: 0,
        };
        if (row.state === "merged") {
          entry.merged += 1;
          if (row.bytes_before != null && row.bytes_after != null) {
            entry.saved += row.bytes_before - row.bytes_after;
          }
        } else if (row.state === "closed") {
          entry.closed += 1;
        }
        byRepo.set(row.repo, entry);
      }
      return [...byRepo].map(([repo, entry]) => ({
        repo,
        merged_pulls: entry.merged,
        closed_pulls: entry.closed,
        merged_saved: entry.saved,
      }));
    }

    // image_cache：installation 级 GROUP BY repo，或单仓 COUNT(DISTINCT path)。
    if (norm.includes("FROM image_cache")) {
      if (norm.includes("GROUP BY repo")) {
        const [installationId] = args as [number];
        const paths = new Map<string, Set<string>>();
        for (const row of this.imageCache) {
          if (
            row.installation_id !== installationId ||
            row.result_hash == null
          ) {
            continue;
          }
          const set = paths.get(row.repo) ?? new Set<string>();
          set.add(row.path);
          paths.set(row.repo, set);
        }
        return [...paths].map(([repo, set]) => ({
          repo,
          images_optimized: set.size,
        }));
      }
      const [installationId, repo] = args as [number, string];
      const paths = new Set<string>();
      for (const row of this.imageCache) {
        if (
          row.installation_id !== installationId ||
          row.repo !== repo ||
          row.result_hash == null
        ) {
          continue;
        }
        paths.add(row.path);
      }
      return [{ images_optimized: paths.size }];
    }

    // decision reason 分布（run_events JOIN runs，30 天窗口）。
    if (norm.includes("FROM run_events e JOIN runs r")) {
      const [installationId, repo, since, limit] = args as [
        number,
        string,
        string,
        number,
      ];
      const runIds = new Set(
        this.runs
          .filter(
            (row) =>
              row.installation_id === installationId && row.repo === repo,
          )
          .map((row) => row.run_id),
      );
      const groups = new Map<string, { count: number; last: string }>();
      for (const event of this.runEvents) {
        if (
          !runIds.has(event.run_id) ||
          event.event !== "decision" ||
          event.reason == null ||
          event.ts < since
        ) {
          continue;
        }
        const group = groups.get(event.reason) ?? {
          count: 0,
          last: event.ts,
        };
        group.count += 1;
        if (event.ts > group.last) group.last = event.ts;
        groups.set(event.reason, group);
      }
      return [...groups]
        .map(([reason, group]) => ({
          reason,
          count: group.count,
          last_seen: group.last,
        }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
        .slice(0, Number(limit));
    }

    if (norm.startsWith("SELECT name, enabled FROM repos")) {
      const [installationId] = args as [number];
      return this.repos
        .filter((row) => row.installation_id === installationId)
        .map((row) => ({ name: row.name, enabled: row.enabled ?? 1 }));
    }

    if (norm.startsWith("SELECT enabled FROM repos")) {
      const [installationId, name] = args as [number, string];
      const row = this.repos.find(
        (entry) =>
          entry.installation_id === installationId && entry.name === name,
      );
      return row ? [{ enabled: row.enabled ?? 1 }] : [];
    }

    if (norm.startsWith("SELECT repo, value FROM settings")) {
      const [installationId, key] = args as [number, string];
      return this.settings
        .filter(
          (entry) =>
            entry.installation_id === installationId && entry.key === key,
        )
        .map((entry) => ({ repo: entry.repo, value: entry.value }));
    }

    if (norm.startsWith("SELECT value FROM settings")) {
      const [installationId, repo, key] = args as [number, string, string];
      const row = this.settings.find(
        (entry) =>
          entry.installation_id === installationId &&
          entry.repo === repo &&
          entry.key === key,
      );
      return row ? [{ value: row.value }] : [];
    }

    if (norm.includes("AS merged_pulls") && norm.includes("AS closed_pulls")) {
      const [installationId, repo] = args as [number, string];
      const rows = this.pulls.filter(
        (row) => row.installation_id === installationId && row.repo === repo,
      );
      const merged = rows.filter((row) => row.state === "merged");
      const closed = rows.filter((row) => row.state === "closed");
      const open = rows.filter((row) => row.state === "open");
      const saved = merged.reduce(
        (sum, row) =>
          row.bytes_before != null && row.bytes_after != null
            ? sum + row.bytes_before - row.bytes_after
            : sum,
        0,
      );
      return [
        {
          merged_pulls: merged.length,
          closed_pulls: closed.length,
          open_pulls: open.length,
          merged_saved_bytes: saved,
        },
      ];
    }

    if (
      norm.startsWith("SELECT pr_number, branch, state, opened_at, closed_at")
    ) {
      const [installationId, repo, limit] = args as [number, string, number];
      return this.pulls
        .filter(
          (row) => row.installation_id === installationId && row.repo === repo,
        )
        .sort((a, b) => (b.opened_at ?? "").localeCompare(a.opened_at ?? ""))
        .slice(0, Number(limit))
        .map((row) => ({
          pr_number: row.pr_number,
          branch: row.branch ?? null,
          state: row.state ?? null,
          opened_at: row.opened_at ?? null,
          closed_at: row.closed_at ?? null,
        }));
    }

    // D16：Marketplace 购买行解析（account_id 优先，account_login 兜底）。
    if (
      norm.startsWith(
        "SELECT plan_id, plan_name, state FROM marketplace_purchases",
      )
    ) {
      const [key] = args as [number | string];
      const byId = norm.includes("WHERE account_id = ?");
      const row = this.marketplacePurchases.find((entry) =>
        byId ? entry.account_id === key : entry.account_login === key,
      );
      if (!row) return [];
      return [
        {
          plan_id: row.plan_id,
          plan_name: row.plan_name ?? null,
          state: row.state ?? "active",
        },
      ];
    }

    // 会话行（真实 requireUser 的刷新链路用；其余用例注入 requireUser 不触达）。
    if (norm.startsWith("SELECT user_login, user_id, user_token")) {
      const [sessionId] = args as [string];
      const row = this.sessions.find((entry) => entry.session_id === sessionId);
      if (!row) return [];
      return [
        {
          user_login: row.user_login ?? null,
          user_id: row.user_id ?? null,
          user_token: row.user_token ?? null,
          refresh_token: row.refresh_token ?? null,
          token_expires_at: row.token_expires_at ?? null,
          expires_at: row.expires_at ?? null,
        },
      ];
    }

    throw new Error(`FakeD1: unexpected query: ${norm}`);
  }

  execute(sql: string, args: unknown[]): void {
    this.executed.push({ sql: sql.replace(/\s+/g, " ").trim(), args });
    const norm = sql.replace(/\s+/g, " ").trim();

    if (norm.startsWith("INSERT INTO repos")) {
      const [installationId, name, enabled] = args as [number, string, number];
      const row = this.repos.find(
        (entry) =>
          entry.installation_id === installationId && entry.name === name,
      );
      if (row) row.enabled = enabled;
      else this.repos.push({ installation_id: installationId, name, enabled });
      return;
    }

    if (norm.startsWith("INSERT INTO settings")) {
      const [installationId, repo, key, value] = args as [
        number,
        string,
        string,
        string | null,
      ];
      const row = this.settings.find(
        (entry) =>
          entry.installation_id === installationId &&
          entry.repo === repo &&
          entry.key === key,
      );
      if (row) row.value = value;
      else
        this.settings.push({
          installation_id: installationId,
          repo,
          key,
          value,
        });
      return;
    }

    if (norm.startsWith("UPDATE sessions")) {
      const [userToken, refreshToken, tokenExpiresAt, sessionId] = args as [
        string,
        string,
        string | null,
        string,
      ];
      const row = this.sessions.find((entry) => entry.session_id === sessionId);
      if (row) {
        row.user_token = userToken;
        row.refresh_token = refreshToken;
        row.token_expires_at = tokenExpiresAt;
      }
      return;
    }

    if (norm.startsWith("DELETE FROM sessions")) {
      const [sessionId] = args as [string];
      this.sessions = this.sessions.filter(
        (row) => row.session_id !== sessionId,
      );
      return;
    }

    throw new Error(`FakeD1: unexpected statement: ${norm}`);
  }
}

/* -------------------------------------------------------------------------- */
/* 夹具：RepoLock / fetch / env                                                */
/* -------------------------------------------------------------------------- */

interface LockCall {
  name: string;
  desc: RunDescriptor;
}

class FakeRepoLock {
  calls: LockCall[] = [];
  result: { started: boolean; coalesced: boolean; quotaExceeded?: boolean } = {
    started: true,
    coalesced: false,
  };

  getByName(name: string) {
    return {
      submit: async (desc: RunDescriptor) => {
        this.calls.push({ name, desc });
        return this.result;
      },
    };
  }
}

interface FetchCall {
  url: string;
  method: string;
  authorization: string | null;
}

type FetchHandler = (
  url: URL,
  init?: RequestInit,
) => Response | Promise<Response>;

function makeFetch(handlers: Record<string, FetchHandler>): {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      const url = new URL(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url: url.toString(),
        method: init?.method ?? "GET",
        authorization: headers.get("authorization"),
      });
      const handler = handlers[url.pathname];
      if (!handler) {
        return jsonResponse({ message: "Not Found" }, 404);
      }
      return handler(url, init);
    },
  };
}

function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** 测试用 RSA 密钥（仅 fixture；generateAppJwt 走真实 RS256 签名路径）。 */
const TEST_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCpwwO+5tuKCt8B
NNJYrr05tRd4l54ta60GMuE7P0wLKv2/+VW/AqnwD6rxRsP6+cKc3B6me40dLG8a
e7fLAvgR2omAGpy1mMwfKkKdMmHIMxWHbYqBbVthgNv8vsjTces4XTMEPfB14mm9
JHxJJA3YLUqIQW2beJuh28+SOnSQgsgZABssSkt53zCCAvhDglc5nhedK5w06/5p
Uafg0KOyOK63/9iQKzBIfIyFMupvMYvjM4J27/xrFN08xN4DN0mXGPNfKf0InGxZ
syBJwzMHC0wS5NxnfdcYj1rSiLmMICvzX+8deeaX5N7xYbIwptPmEmWhlbhC59pI
5dtmnnhJAgMBAAECggEADIKL/J3rkL0jWOXpGFLsK9v9+kuGAwfbzMikE2cjNfF5
mJOJr5VFK6Uj7jrOR2jvX/rSoWcaa4tyNovma+XwnPQzTMbpRHKZnDRTi10Cmqu1
CvFWExqZcNJ7o6D1kKtk75biow3jcfR44VDWfddT09nmk6rqplnZcjCOF9MJ8vop
YzbD/Hp6qdRwflAYPMBT5E1nZBxkmRRng6MtGHaaWjJldD03h6McX5/Gm213jILQ
mVbizUAlWjWYT/xycsqIh6wgbw/N7yNsY8nhs5JIN3UVm18SeBY+rA57lXca499t
dJkLgdJHZ3fxtWD1F0ZLSqKCSMrOdPvkEo8aoWLg2QKBgQDlDktdIDGqbyPUhvS+
Rzf6UuOHYsFhByad0awPNleoatJpsAls9rKVwitH/74LS4nCRf6na54wT6/DMiHu
QeIesPZLHBIJYlrIVsz6mLCynh3xe4zNa1xQwAd3SL2GmnwF9jY1GG57JadxStRC
i+tNG2t0IVFnz2vtPW63oiMYzQKBgQC9uyj6Mqk55jsQWh61jeYXbZB3E0fD4wDz
7LbCKdbXWbNO4iHzprBkvG4k/163OcsVssE9GdiraLWQ6B1jMWsK7KxrFNTzTtP3
bxl8TvuPgRvxsQsMCNdoEAId5v9duOE44oALO/+PgTj+KJkFFgQJkKVbgAzNWRgp
qV2UfRSNbQKBgQDWez8YkYfQFsfPPxu3fMqu7KS/Zjq7l02So/3gNLt6KaSjcEIz
NQHed3W9snyK6Q2yy4X70SrMBCIJvkzFZA3PPVcy17MP9HgbdiP0V7vFVYemUlFz
HJ/RwS58hLFrdAbEMltp9lmlmImk7TO6qHgJuK4yjOxEL5bZDBg7fWgt1QKBgBL0
JoTQGM267T2V8ylp8ol2nY73sxyjic3UYPGGonrC8EG6H3Aqv8ZgeJRjmn+tW1dg
kyNaeKWvASxns7/cCPh/aj4MR7XCszQtuhsL/N96I2OCrzrVi0dPChcYo3wmYwF+
xxHYPZCFdT8WqSqz51VZSNuaMC03cE2BKOMTl8EFAoGBAKGoOXHnbynE3IBT6o+N
8Do36kj9FB1HraS8cuJ9xaBCl2Y0U3resTAdKXQE/ydK9oVmOgNTrnOGFBfBMDy8
RY4dQJwkJwJWBetXoroje9KzBoskgwkoJrhAkDZmpkDPQKzIZa8BQTLkKA4D0JZH
FhE5bYB/GjgmvqyUcaStKpp8
-----END PRIVATE KEY-----`;

const USER: SessionUser = {
  login: "octocat",
  userId: 583231,
  token: "user-token",
};

interface Harness {
  env: Env;
  db: FakeD1;
  lock: FakeRepoLock;
  deps: ApiDeps;
  fetchCalls: FetchCall[];
}

function makeHarness(options: {
  seed?: Seed;
  handlers: Record<string, FetchHandler>;
  user?: SessionUser | null;
  appSlug?: string;
  /** `QUOTA_PRIVATE_REPOS`（字符串 vars；缺省 = 不限）。 */
  quotaPrivateRepos?: string;
  /** D16：`BILLING_MODE`（"marketplace" 启用计划配额）。 */
  billingMode?: string;
  /** D16：`PLAN_PRIVATE_CAPS` JSON。 */
  planPrivateCaps?: string;
  /** D16：`FREE_PRIVATE_CAP`。 */
  freePrivateCap?: string;
}): Harness {
  const db = new FakeD1(options.seed);
  const lock = new FakeRepoLock();
  const gh = makeFetch(options.handlers);
  const user = options.user === undefined ? USER : options.user;

  const env = {
    DB: db,
    REPO_LOCK: lock,
    GITHUB_APP_SLUG: options.appSlug,
    GITHUB_APP_ID: "1",
    GITHUB_PRIVATE_KEY: TEST_KEY_PEM,
    GITHUB_CLIENT_ID: "Iv1.test-client-id",
    GITHUB_CLIENT_SECRET: "test-client-secret",
    QUOTA_PRIVATE_REPOS: options.quotaPrivateRepos,
    BILLING_MODE: options.billingMode,
    PLAN_PRIVATE_CAPS: options.planPrivateCaps,
    FREE_PRIVATE_CAP: options.freePrivateCap,
  } as unknown as Env;

  return {
    env,
    db,
    lock,
    fetchCalls: gh.calls,
    deps: {
      fetch: gh.fetch,
      requireUser: async () => user,
    },
  };
}

function callApi(
  harness: Harness,
  path: string,
  init: RequestInit = {},
): Promise<Response | null> {
  const request = new Request(`https://dash.test${path}`, init);
  return handleApiRoute(
    harness.env,
    request,
    new URL(request.url),
    harness.deps,
  );
}

function postJson(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** GitHub 侧对某仓库的标准响应（可见 + installation 42）。 */
function repoHandlers(
  fullName = "o/r",
  extra: Record<string, FetchHandler> = {},
  isPrivate = false,
): Record<string, FetchHandler> {
  return {
    [`/repos/${fullName}`]: () =>
      jsonResponse({
        full_name: fullName,
        private: isPrivate,
        default_branch: "main",
      }),
    [`/repos/${fullName}/installation`]: () => jsonResponse({ id: 42 }),
    ...extra,
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

/* -------------------------------------------------------------------------- */
/* 路由分派                                                                    */
/* -------------------------------------------------------------------------- */

describe("路由分派", () => {
  it("非 /api 前缀返回 null（交上游）", async () => {
    const harness = makeHarness({ handlers: {} });
    await expect(callApi(harness, "/healthz")).resolves.toBeNull();
    await expect(callApi(harness, "/")).resolves.toBeNull();
    expect(harness.fetchCalls).toHaveLength(0);
  });

  it("/api/hook 与 /api/auth/* 不归本模块，返回 null", async () => {
    const harness = makeHarness({ handlers: {} });
    await expect(
      callApi(harness, "/api/hook", postJson({})),
    ).resolves.toBeNull();
    await expect(callApi(harness, "/api/auth/login")).resolves.toBeNull();
    await expect(callApi(harness, "/api/nope")).resolves.toBeNull();
  });

  it("方法不符 / 未知 action 返回 null，且不触发 requireUser", async () => {
    const harness = makeHarness({ handlers: {} });
    const requireUser = vi.fn(async () => USER);
    harness.deps.requireUser = requireUser;

    await expect(
      callApi(harness, "/api/me", { method: "POST" }),
    ).resolves.toBeNull();
    await expect(callApi(harness, "/api/repos/o/r/nope")).resolves.toBeNull();
    expect(requireUser).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* 401 守卫                                                                    */
/* -------------------------------------------------------------------------- */

describe("会话守卫", () => {
  it("未登录 → 401 {error:'unauthorized'}（含 /api/me、/api/repos）", async () => {
    const harness = makeHarness({ handlers: {}, user: null });

    const me = await callApi(harness, "/api/me");
    expect(me?.status).toBe(401);
    expect(await me?.json()).toEqual({ error: "unauthorized" });

    const repos = await callApi(harness, "/api/repos");
    expect(repos?.status).toBe(401);
    expect(harness.fetchCalls).toHaveLength(0);
  });

  it("未登录 → optimize/settings/stats 一律 401", async () => {
    const harness = makeHarness({ handlers: {}, user: null });
    for (const [path, init] of [
      ["/api/repos/o/r/optimize", { method: "POST" }],
      ["/api/repos/o/r/settings", postJson({ enabled: false })],
      ["/api/repos/o/r/stats", {}],
    ] as const) {
      const res = await callApi(harness, path, init);
      expect(res?.status).toBe(401);
      expect(await res?.json()).toEqual({ error: "unauthorized" });
    }
  });

  it("GET /api/me → login / userId / installUrl（缺省 null）+ plan 摘要", async () => {
    const harness = makeHarness({ handlers: {} });
    const res = await callApi(harness, "/api/me");
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({
      login: "octocat",
      userId: 583231,
      installUrl: null,
      plan: { name: null, privateLimit: 0, source: "env" },
    });
  });

  it("GET /api/me → 配置 GITHUB_APP_SLUG 时返回安装页直达链接", async () => {
    const harness = makeHarness({ handlers: {}, appSlug: "my-imgbot" });
    const res = await callApi(harness, "/api/me");
    expect(await res?.json()).toEqual({
      login: "octocat",
      userId: 583231,
      installUrl: "https://github.com/apps/my-imgbot/installations/new",
      plan: { name: null, privateLimit: 0, source: "env" },
    });
  });
});

/* -------------------------------------------------------------------------- */
/* 上游 401（user token 过期/被撤销）                                          */
/* -------------------------------------------------------------------------- */

describe("GitHub 401 → 401 unauthorized + 清会话", () => {
  const COOKIE = { cookie: "ib_session=sess-1" };

  it("listRepos 401（/user/installations）→ 401 而非 502，并删掉 sessions 行", async () => {
    const harness = makeHarness({
      handlers: {
        "/user/installations": () =>
          jsonResponse({ message: "Bad credentials" }, 401),
      },
      seed: { sessions: [{ session_id: "sess-1" }] },
    });

    const res = await callApi(harness, "/api/repos", { headers: COOKIE });

    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ error: "unauthorized" });
    expect(harness.db.sessions).toEqual([]);
    const deletes = harness.db.executed.filter((entry) =>
      entry.sql.includes("DELETE FROM sessions"),
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args).toEqual(["sess-1"]);
  });

  it("repo 调用 401（resolveRepoAccess）→ 同样 401 + 清会话，且不启动 run", async () => {
    const harness = makeHarness({
      handlers: {
        "/repos/o/r": () => jsonResponse({ message: "Bad credentials" }, 401),
      },
      seed: { sessions: [{ session_id: "sess-1" }] },
    });

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
      headers: COOKIE,
    });

    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ error: "unauthorized" });
    expect(harness.db.sessions).toEqual([]);
    expect(harness.lock.calls).toHaveLength(0);
  });

  it("无会话 cookie 时仍返回 401（只是没有行可删）", async () => {
    const harness = makeHarness({
      handlers: {
        "/user/installations": () => jsonResponse({ message: "boom" }, 401),
      },
    });

    const res = await callApi(harness, "/api/repos");
    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ error: "unauthorized" });
    expect(
      harness.db.executed.filter((entry) =>
        entry.sql.includes("DELETE FROM sessions"),
      ),
    ).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* 会话 access token 刷新（真实 requireUser 串联）                             */
/* -------------------------------------------------------------------------- */

describe("真实 requireUser：临近过期先刷新再用新 token 调 GitHub", () => {
  const COOKIE = { cookie: "ib_session=sess-1" };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** 会话行：token 60 秒后到期，带 refresh token。 */
  function expiringSession(now: number): SessionSeed {
    return {
      session_id: "sess-1",
      user_login: "octocat",
      user_id: 583231,
      user_token: "gho_old",
      refresh_token: "gho_refresh_old",
      token_expires_at: new Date(now + 60_000).toISOString(),
      expires_at: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    };
  }

  it("刷新成功 → GitHub 调用带新 token，行内 refresh token 轮换", async () => {
    const now = Date.now();
    const harness = makeHarness({
      handlers: {
        "/user/installations": () => jsonResponse({ installations: [] }),
      },
      seed: { sessions: [expiringSession(now)] },
    });
    // requireUser 走 globalThis.fetch（api 侧 GitHub 调用走注入的 deps.fetch）。
    const refreshCalls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      async (input: string, init?: RequestInit): Promise<Response> => {
        refreshCalls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)),
        });
        return jsonResponse({
          access_token: "gho_refreshed",
          refresh_token: "gho_refresh_next",
          expires_in: 28800,
        });
      },
    );
    harness.deps.requireUser = undefined;

    const res = await callApi(harness, "/api/repos", { headers: COOKIE });

    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual([]);
    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0].url).toBe(
      "https://github.com/login/oauth/access_token",
    );
    expect(refreshCalls[0].body).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "gho_refresh_old",
    });

    // 关键：后续 GitHub 调用用的是刷新后的 token，不是行里的旧值。
    expect(harness.fetchCalls[0].authorization).toBe("Bearer gho_refreshed");
    const row = harness.db.sessions.find(
      (entry) => entry.session_id === "sess-1",
    )!;
    expect(row.user_token).toBe("gho_refreshed");
    expect(row.refresh_token).toBe("gho_refresh_next");
  });

  it("刷新被拒（401）→ 请求 401 unauthorized 且删会话行", async () => {
    const now = Date.now();
    const harness = makeHarness({
      handlers: {
        "/user/installations": () => jsonResponse({ installations: [] }),
      },
      seed: { sessions: [expiringSession(now)] },
    });
    vi.stubGlobal("fetch", async () =>
      jsonResponse({ error: "bad_refresh_token" }, 401),
    );
    harness.deps.requireUser = undefined;

    const res = await callApi(harness, "/api/repos", { headers: COOKIE });

    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ error: "unauthorized" });
    expect(harness.fetchCalls).toHaveLength(0);
    expect(harness.db.sessions).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Origin 校验（CSRF 纵深防御）                                                */
/* -------------------------------------------------------------------------- */

describe("POST 的 Origin 校验", () => {
  it("异源 Origin → 403 forbidden，且不触达 GitHub / D1", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });

    for (const [path, init] of [
      [
        "/api/repos/o/r/settings",
        {
          ...postJson({ enabled: false }),
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
          },
        },
      ],
      [
        "/api/repos/o/r/optimize",
        { method: "POST", headers: { origin: "https://evil.example" } },
      ],
    ] as const) {
      const res = await callApi(harness, path, init);
      expect(res?.status).toBe(403);
      expect(await res?.json()).toEqual({ error: "forbidden" });
    }

    expect(harness.fetchCalls).toHaveLength(0);
    expect(harness.db.executed).toHaveLength(0);
  });

  it("同源 Origin（含端口比较用 host）→ 放行", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });

    const res = await callApi(harness, "/api/repos/o/r/settings", {
      ...postJson({ enabled: false }),
      headers: {
        "content-type": "application/json",
        origin: "https://dash.test",
      },
    });

    expect(res?.status).toBe(200);
  });

  it("缺 Origin（非浏览器客户端）→ 放行", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });
    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(202);
  });

  it("畸形 Origin（`null`）→ 视为跨源 403", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });
    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
      headers: { origin: "null" },
    });
    expect(res?.status).toBe(403);
  });

  it("GET 读取类请求不做 Origin 校验（stats 正常 200）", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: {},
    });
    const res = await callApi(harness, "/api/repos/o/r/stats", {
      headers: { origin: "https://evil.example" },
    });
    expect(res?.status).toBe(200);
  });
});

/* -------------------------------------------------------------------------- */
/* GET /api/repos                                                              */
/* -------------------------------------------------------------------------- */

describe("GET /api/repos", () => {
  it("拼装 GitHub 仓库列表与 D1 聚合（最近 run / 节省量 / PR 数 / enabled）", async () => {
    const harness = makeHarness({
      handlers: {
        "/user/installations": () =>
          jsonResponse({ installations: [{ id: 42 }] }),
        "/user/installations/42/repositories": () =>
          jsonResponse({
            repositories: [
              { full_name: "o/r", private: true },
              { full_name: "o/other", private: false },
            ],
          }),
      },
      seed: {
        runs: [
          {
            run_id: "run-new",
            installation_id: 42,
            repo: "o/r",
            trigger: "push",
            state: "done",
            images_optimized: 4,
            bytes_before: 10_000,
            bytes_after: 8_000,
            created_at: "2026-11-17T10:00:00Z",
          },
          {
            run_id: "run-old",
            installation_id: 42,
            repo: "o/r",
            trigger: "schedule",
            state: "skipped_nochange",
            images_optimized: 0,
            bytes_before: 5_000,
            bytes_after: 5_000,
            created_at: "2026-11-16T10:00:00Z",
          },
        ],
        pulls: [
          {
            installation_id: 42,
            repo: "o/r",
            pr_number: 1,
            state: "merged",
            bytes_before: 1_000,
            bytes_after: 400,
          },
          { installation_id: 42, repo: "o/r", pr_number: 2, state: "closed" },
          {
            installation_id: 42,
            repo: "o/other",
            pr_number: 3,
            state: "merged",
            bytes_before: 500,
            bytes_after: 500,
          },
        ],
        imageCache: [
          {
            installation_id: 42,
            repo: "o/r",
            path: "a.png",
            result_hash: "h1",
          },
          {
            installation_id: 42,
            repo: "o/r",
            path: "a.png",
            result_hash: "h1b",
          },
          {
            installation_id: 42,
            repo: "o/r",
            path: "b.png",
            result_hash: "h2",
          },
          {
            installation_id: 42,
            repo: "o/r",
            path: "c.png",
            result_hash: null,
          },
          {
            installation_id: 42,
            repo: "o/other",
            path: "d.png",
            result_hash: "h3",
          },
        ],
        repos: [{ installation_id: 42, name: "o/r", enabled: 0 }],
        settings: [
          {
            installation_id: 42,
            repo: "o/r",
            key: "default_branch_override",
            value: "develop",
          },
        ],
      },
    });

    const res = await callApi(harness, "/api/repos");
    expect(res?.status).toBe(200);
    const body = (await res?.json()) as ReposApiEntry[];

    expect(body).toEqual([
      {
        fullName: "o/other",
        isPrivate: false,
        enabled: true,
        installationId: 42,
        lastRunAt: null,
        lastRunState: null,
        lastRunImages: null,
        lastRunSavedBytes: 0,
        lastRunError: null,
        totalSavedBytes: 0,
        prCount: 1,
        mergedSavedBytes: 0,
        mergedPulls: 1,
        closedPulls: 0,
        pullAcceptancePct: 100,
        imagesOptimized: 1,
        defaultBranchOverride: null,
      },
      {
        fullName: "o/r",
        isPrivate: true,
        enabled: false,
        installationId: 42,
        lastRunAt: "2026-11-17T10:00:00Z",
        lastRunState: "done",
        lastRunImages: 4,
        lastRunSavedBytes: 2_000,
        lastRunError: null,
        totalSavedBytes: 2_000,
        prCount: 2,
        mergedSavedBytes: 600,
        mergedPulls: 1,
        closedPulls: 1,
        pullAcceptancePct: 50,
        imagesOptimized: 2,
        defaultBranchOverride: "develop",
      },
    ]);

    // 用用户 token（不是 installation token）访问 /user/* 系端点。
    expect(harness.fetchCalls[0]?.authorization).toBe("Bearer user-token");
    expect(harness.fetchCalls[0]?.url).toContain("per_page=100");
  });

  it("SQL 聚合的节省量语义与 savedBytes 一致（NULL 记 0、不 clamp 负值）", async () => {
    const harness = makeHarness({
      handlers: {
        "/user/installations": () =>
          jsonResponse({ installations: [{ id: 42 }] }),
        "/user/installations/42/repositories": () =>
          jsonResponse({
            repositories: [{ full_name: "o/r", private: false }],
          }),
      },
      seed: {
        runs: [
          {
            run_id: "run-new",
            installation_id: 42,
            repo: "o/r",
            trigger: "push",
            state: "failed",
            bytes_before: null,
            bytes_after: 100,
            error: "boom",
            created_at: "2026-11-17T10:00:00Z",
          },
          {
            run_id: "run-mid",
            installation_id: 42,
            repo: "o/r",
            trigger: "push",
            state: "done",
            bytes_before: 5_000,
            bytes_after: null,
            created_at: "2026-11-16T10:00:00Z",
          },
          {
            run_id: "run-old",
            installation_id: 42,
            repo: "o/r",
            trigger: "push",
            state: "done",
            bytes_before: 1_000,
            bytes_after: 1_200,
            created_at: "2026-11-15T10:00:00Z",
          },
        ],
      },
    });

    const res = await callApi(harness, "/api/repos");
    expect(res?.status).toBe(200);
    const body = (await res?.json()) as ReposApiEntry[];

    expect(body).toHaveLength(1);
    // -100（null→0） + 5000（null→0） + -200（变大的 run 不 clamp）
    expect(body[0]?.totalSavedBytes).toBe(4_700);
    expect(body[0]?.lastRunAt).toBe("2026-11-17T10:00:00Z");
    expect(body[0]?.lastRunState).toBe("failed");
    // 最近一条 run：无 images_optimized（null）、savedBytes 语义（null→0）、error 原文。
    expect(body[0]?.lastRunImages).toBeNull();
    expect(body[0]?.lastRunSavedBytes).toBe(-100);
    expect(body[0]?.lastRunError).toBe("boom");
    // 没有任何 PR 定论 → 接受率 null（不是 0）。
    expect(body[0]?.mergedPulls).toBe(0);
    expect(body[0]?.closedPulls).toBe(0);
    expect(body[0]?.pullAcceptancePct).toBeNull();
    expect(body[0]?.imagesOptimized).toBe(0);
  });

  it("无安装 → 空数组，且不查 D1 聚合", async () => {
    const harness = makeHarness({
      handlers: {
        "/user/installations": () => jsonResponse({ installations: [] }),
      },
    });
    const res = await callApi(harness, "/api/repos");
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual([]);
    expect(harness.fetchCalls).toHaveLength(1);
  });

  it("按 Link rel=next 翻页拉取 installations", async () => {
    let page = 0;
    const harness = makeHarness({
      handlers: {
        "/user/installations": () => {
          page += 1;
          if (page === 1) {
            return jsonResponse({ installations: [{ id: 1 }] }, 200, {
              link: '<https://api.github.com/user/installations?page=2>; rel="next"',
            });
          }
          return jsonResponse({ installations: [{ id: 2 }] });
        },
        "/user/installations/1/repositories": () =>
          jsonResponse({
            repositories: [{ full_name: "a/one", private: false }],
          }),
        "/user/installations/2/repositories": () =>
          jsonResponse({
            repositories: [{ full_name: "b/two", private: false }],
          }),
      },
    });

    const res = await callApi(harness, "/api/repos");
    const body = (await res?.json()) as ReposApiEntry[];
    expect(body.map((entry) => entry.fullName)).toEqual(["a/one", "b/two"]);
    expect(body.map((entry) => entry.installationId)).toEqual([1, 2]);
    expect(body.every((entry) => entry.enabled)).toBe(true);
  });

  it("GitHub 5xx → 502 {error:'github_error'}", async () => {
    const harness = makeHarness({
      handlers: {
        "/user/installations": () => jsonResponse({ message: "boom" }, 500),
      },
    });
    const res = await callApi(harness, "/api/repos");
    expect(res?.status).toBe(502);
    expect(await res?.json()).toEqual({ error: "github_error" });
  });
});

/* -------------------------------------------------------------------------- */
/* POST /api/repos/{owner}/{name}/optimize                                     */
/* -------------------------------------------------------------------------- */

describe("POST /api/repos/{owner}/{name}/optimize", () => {
  it("仓库不可见（GitHub 404）→ 403，且不调 RepoLock", async () => {
    const harness = makeHarness({
      handlers: {
        "/repos/o/r": () => jsonResponse({ message: "Not Found" }, 404),
      },
    });

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: "forbidden" });
    expect(harness.lock.calls).toHaveLength(0);
  });

  it("URL 段大小写 ≠ GitHub 规范名 → 锁键与描述符用规范名（P1）", async () => {
    const harness = makeHarness({
      handlers: {
        "/repos/Foo/Bar": () =>
          jsonResponse({
            full_name: "foo/bar",
            private: false,
            default_branch: "main",
          }),
        "/repos/Foo/Bar/installation": () => jsonResponse({ id: 42 }),
      },
    });

    const res = await callApi(harness, "/api/repos/Foo/Bar/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(202);
    expect(harness.lock.calls[0]?.name).toBe("repo:42/foo/bar");
    expect(harness.lock.calls[0]?.desc.repo).toBe("foo/bar");
  });

  it("成功 → 202，submit 参数为 trigger:'manual' / base_ref:'' / run_id=UUID", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(202);
    const body = (await res?.json()) as {
      runId: string;
      started: boolean;
      coalesced: boolean;
    };
    expect(body.started).toBe(true);
    expect(body.coalesced).toBe(false);
    expect(body.runId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    expect(harness.lock.calls).toHaveLength(1);
    expect(harness.lock.calls[0].name).toBe("repo:42/o/r");
    expect(harness.lock.calls[0].desc).toEqual({
      run_id: body.runId,
      installation_id: 42,
      repo: "o/r",
      trigger: "manual",
      base_ref: "",
      private: false,
    });

    // /user/* 系端点必须用用户 token（不是 installation token）；
    // /installation 归属查询改用 App JWT（见"主体分离"用例）。
    expect(
      harness.fetchCalls
        .filter((call) => call.url.includes("/user/"))
        .every((call) => call.authorization === "Bearer user-token"),
    ).toBe(true);
  });

  it("installation 归属用 App JWT、可见性用用户 token（§4.1 主体分离）", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(202);

    const repoCall = harness.fetchCalls.find((c) =>
      c.url.endsWith("/repos/o/r"),
    );
    const installCall = harness.fetchCalls.find((c) =>
      c.url.includes("/installation"),
    );
    expect(repoCall?.authorization).toBe("Bearer user-token");
    expect(installCall?.authorization).toMatch(
      /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/,
    );
    expect(installCall?.authorization).not.toBe("Bearer user-token");
  });

  it("配额用尽（D10）→ 429 {error:'quota_exceeded'}", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });
    harness.lock.result = {
      started: false,
      coalesced: false,
      quotaExceeded: true,
    };

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(429);
    expect(await res?.json()).toEqual({ error: "quota_exceeded" });
  });

  it("锁被占用 → 202 透传 coalesced", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });
    harness.lock.result = { started: false, coalesced: true };

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(202);
    expect(await res?.json()).toMatchObject({
      started: false,
      coalesced: true,
    });
  });

  it("App 未安装（installation 404）→ 403", async () => {
    const harness = makeHarness({
      handlers: {
        "/repos/o/r": () => jsonResponse({ full_name: "o/r", private: false }),
        "/repos/o/r/installation": () =>
          jsonResponse({ message: "Not Found" }, 404),
      },
    });
    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });
    expect(res?.status).toBe(403);
    expect(harness.lock.calls).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* POST /api/repos/{owner}/{name}/settings                                     */
/* -------------------------------------------------------------------------- */

describe("POST /api/repos/{owner}/{name}/settings", () => {
  it("enabled + defaultBranchOverride 各写一条 UPSERT，返回更新后对象", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: {
        repos: [{ installation_id: 42, name: "o/r", enabled: 1 }],
        settings: [
          {
            installation_id: 42,
            repo: "o/r",
            key: "default_branch_override",
            value: "main",
          },
        ],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/r/settings",
      postJson({ enabled: false, defaultBranchOverride: "release" }),
    );

    expect(res?.status).toBe(200);
    const body = (await res?.json()) as RepoSettings;
    expect(body).toEqual({
      fullName: "o/r",
      enabled: false,
      defaultBranchOverride: "release",
    });

    expect(harness.db.executed).toHaveLength(2);
    const [reposWrite, settingsWrite] = harness.db.executed;

    expect(reposWrite.sql).toContain("INSERT INTO repos");
    expect(reposWrite.sql).toContain("ON CONFLICT(installation_id, name)");
    expect(reposWrite.args).toEqual([42, "o/r", 0]);

    expect(settingsWrite.sql).toContain("INSERT INTO settings");
    expect(settingsWrite.sql).toContain(
      "ON CONFLICT(installation_id, repo, key)",
    );
    expect(settingsWrite.args).toEqual([
      42,
      "o/r",
      "default_branch_override",
      "release",
    ]);
  });

  it("只传 enabled → 不写 settings，override 保持原值", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: {
        settings: [
          {
            installation_id: 42,
            repo: "o/r",
            key: "default_branch_override",
            value: "develop",
          },
        ],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/r/settings",
      postJson({ enabled: false }),
    );

    expect(await res?.json()).toEqual({
      fullName: "o/r",
      enabled: false,
      defaultBranchOverride: "develop",
    });
    expect(harness.db.executed).toHaveLength(1);
    expect(harness.db.executed[0].sql).toContain("INSERT INTO repos");
  });

  it("defaultBranchOverride:null（或空串）→ 清除覆盖", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: {
        settings: [
          {
            installation_id: 42,
            repo: "o/r",
            key: "default_branch_override",
            value: "develop",
          },
        ],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/r/settings",
      postJson({ defaultBranchOverride: null }),
    );

    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({
      fullName: "o/r",
      enabled: true,
      defaultBranchOverride: null,
    });
    expect(harness.db.executed[0].args).toEqual([
      42,
      "o/r",
      "default_branch_override",
      null,
    ]);
  });

  it("非法 body → 400（空对象 / 类型错误 / 未知键 / 非 JSON）", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });

    for (const body of [
      {},
      { enabled: "yes" },
      { defaultBranchOverride: 5 },
      { nope: 1 },
    ]) {
      const res = await callApi(
        harness,
        "/api/repos/o/r/settings",
        postJson(body),
      );
      expect(res?.status).toBe(400);
      expect(await res?.json()).toEqual({ error: "invalid_body" });
    }

    const badJson = await callApi(harness, "/api/repos/o/r/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(badJson?.status).toBe(400);

    // 校验失败不应触碰 GitHub 或 D1。
    expect(harness.fetchCalls).toHaveLength(0);
    expect(harness.db.executed).toHaveLength(0);
  });

  it("仓库不可见 → 403", async () => {
    const harness = makeHarness({
      handlers: {
        "/repos/o/r": () => jsonResponse({ message: "Not Found" }, 404),
      },
    });
    const res = await callApi(
      harness,
      "/api/repos/o/r/settings",
      postJson({ enabled: true }),
    );
    expect(res?.status).toBe(403);
    expect(harness.db.executed).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* 私有仓库启用配额（QUOTA_PRIVATE_REPOS）                                      */
/* -------------------------------------------------------------------------- */

/** `GET /user/installations/{id}/repositories` 的固定响应。 */
function repoListHandler(
  repos: Array<{ fullName: string; private: boolean }>,
): FetchHandler {
  return () =>
    jsonResponse({
      repositories: repos.map((repo) => ({
        full_name: repo.fullName,
        private: repo.private,
      })),
    });
}

describe("POST /api/repos/{owner}/{name}/settings 私有仓库配额", () => {
  it("私有仓库达上限 → 429 private_quota_exceeded，且不写 D1", async () => {
    const harness = makeHarness({
      quotaPrivateRepos: "1",
      handlers: repoHandlers(
        "o/private-r",
        {
          "/user/installations/42/repositories": repoListHandler([
            { fullName: "o/private-r", private: true },
            { fullName: "o/other", private: true },
          ]),
        },
        true,
      ),
      seed: {
        repos: [{ installation_id: 42, name: "o/other", enabled: 1 }],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ enabled: true }),
    );

    expect(res?.status).toBe(429);
    expect(await res?.json()).toEqual({ error: "private_quota_exceeded" });
    expect(harness.db.executed).toHaveLength(0);
    expect(
      harness.fetchCalls.some((call) =>
        call.url.includes("/user/installations/42/repositories"),
      ),
    ).toBe(true);
  });

  it("公开仓库不受私有配额约束（达上限也放行，且不拉仓库清单）", async () => {
    const harness = makeHarness({
      quotaPrivateRepos: "1",
      handlers: repoHandlers("o/public-r"),
      seed: {
        repos: [{ installation_id: 42, name: "o/other", enabled: 1 }],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/public-r/settings",
      postJson({ enabled: true }),
    );

    expect(res?.status).toBe(200);
    expect(harness.db.executed).toHaveLength(1);
    expect(harness.db.executed[0].args).toEqual([42, "o/public-r", 1]);
    expect(
      harness.fetchCalls.some((call) =>
        call.url.includes("/user/installations/42/repositories"),
      ),
    ).toBe(false);
  });

  it("未达上限 → 放行；已停用的私有仓库不占名额；目标仓库自身不计入", async () => {
    const harness = makeHarness({
      quotaPrivateRepos: "2",
      handlers: repoHandlers(
        "o/private-r",
        {
          "/user/installations/42/repositories": repoListHandler([
            { fullName: "o/private-r", private: true },
            { fullName: "o/other", private: true },
            { fullName: "o/off", private: true },
            { fullName: "o/public-r", private: false },
          ]),
        },
        true,
      ),
      seed: {
        repos: [
          { installation_id: 42, name: "o/private-r", enabled: 0 },
          { installation_id: 42, name: "o/other", enabled: 1 },
          { installation_id: 42, name: "o/off", enabled: 0 },
        ],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ enabled: true }),
    );

    // 已启用私有仓库 = o/other（1 个）< 2 → 放行。
    expect(res?.status).toBe(200);
    expect(harness.db.executed).toHaveLength(1);
    expect(harness.db.executed[0].args).toEqual([42, "o/private-r", 1]);
  });

  it("不限额（0）→ 私有仓库直接放行，不查 GitHub 仓库清单", async () => {
    const harness = makeHarness({
      quotaPrivateRepos: "0",
      handlers: repoHandlers(
        "o/private-r",
        {
          // 若被调用会返回多到超额的私有仓库；断言它从未被请求。
          "/user/installations/42/repositories": repoListHandler([
            { fullName: "o/a", private: true },
            { fullName: "o/b", private: true },
          ]),
        },
        true,
      ),
      seed: {
        repos: [
          { installation_id: 42, name: "o/a", enabled: 1 },
          { installation_id: 42, name: "o/b", enabled: 1 },
        ],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ enabled: true }),
    );

    expect(res?.status).toBe(200);
    expect(harness.db.executed).toHaveLength(1);
    expect(
      harness.fetchCalls.some((call) =>
        call.url.includes("/user/installations/42/repositories"),
      ),
    ).toBe(false);
  });

  it("只传 defaultBranchOverride → 不触发私有配额", async () => {
    const harness = makeHarness({
      quotaPrivateRepos: "1",
      handlers: repoHandlers("o/private-r", {}, true),
      seed: {
        repos: [{ installation_id: 42, name: "o/other", enabled: 1 }],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ defaultBranchOverride: "release" }),
    );

    expect(res?.status).toBe(200);
    expect(harness.db.executed).toHaveLength(1);
    expect(harness.db.executed[0].sql).toContain("INSERT INTO settings");
    expect(
      harness.fetchCalls.some((call) =>
        call.url.includes("/user/installations/42/repositories"),
      ),
    ).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* D16 计费层：Marketplace 计划驱动私有配额                                     */
/* -------------------------------------------------------------------------- */

describe("Marketplace 计划（BILLING_MODE=marketplace）", () => {
  /** installation 响应里的账户 id（与集市 account.id 同源）。 */
  const installationWithAccount = {
    "/repos/o/private-r/installation": () =>
      jsonResponse({ id: 42, account: { id: 583231, login: "octocat" } }),
    "/repos/o/r/installation": () =>
      jsonResponse({ id: 42, account: { id: 583231, login: "octocat" } }),
  };

  it("GET /api/me → plan 摘要来自 active 计划映射", async () => {
    const harness = makeHarness({
      handlers: {},
      billingMode: "marketplace",
      planPrivateCaps: '{"1001":3,"1002":10}',
      seed: {
        marketplacePurchases: [
          {
            account_id: 583231,
            account_login: "octocat",
            plan_id: 1001,
            plan_name: "Agency",
            state: "active",
          },
        ],
      },
    });

    const res = await callApi(harness, "/api/me");
    expect(res?.status).toBe(200);
    expect(await res?.json()).toMatchObject({
      plan: { name: "Agency", privateLimit: 3, source: "plan" },
    });
  });

  it("GET /api/me → 已取消 / 未知计划 → 免费档（source: free）", async () => {
    const cancelled = makeHarness({
      handlers: {},
      billingMode: "marketplace",
      planPrivateCaps: '{"1001":3}',
      seed: {
        marketplacePurchases: [
          {
            account_id: 583231,
            plan_id: 1001,
            plan_name: "Agency",
            state: "cancelled",
          },
        ],
      },
    });
    expect(
      (
        (await (await callApi(cancelled, "/api/me"))?.json()) as {
          plan: unknown;
        }
      ).plan,
    ).toEqual({ name: null, privateLimit: 0, source: "free" });

    const unknownPlan = makeHarness({
      handlers: {},
      billingMode: "marketplace",
      planPrivateCaps: '{"1001":3}',
      seed: {
        marketplacePurchases: [
          {
            account_id: 583231,
            plan_id: 999999,
            plan_name: "Mystery",
            state: "active",
          },
        ],
      },
    });
    expect(
      (
        (await (await callApi(unknownPlan, "/api/me"))?.json()) as {
          plan: unknown;
        }
      ).plan,
    ).toEqual({ name: null, privateLimit: 0, source: "free" });
  });

  it("启用私有仓库达计划上限 → 429，且不写 D1", async () => {
    const harness = makeHarness({
      handlers: repoHandlers(
        "o/private-r",
        {
          ...installationWithAccount,
          "/user/installations/42/repositories": repoListHandler([
            { fullName: "o/private-r", private: true },
            { fullName: "o/other", private: true },
          ]),
        },
        true,
      ),
      billingMode: "marketplace",
      planPrivateCaps: '{"1001":1}',
      seed: {
        // 账户 id 精确命中；account_login 故意写错，证明优先用 account.id。
        marketplacePurchases: [
          {
            account_id: 583231,
            account_login: "not-octocat",
            plan_id: 1001,
            plan_name: "Agency",
            state: "active",
          },
        ],
        repos: [{ installation_id: 42, name: "o/other", enabled: 1 }],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ enabled: true }),
    );

    expect(res?.status).toBe(429);
    expect(await res?.json()).toEqual({ error: "private_quota_exceeded" });
    expect(harness.db.executed).toHaveLength(0);
  });

  it("升级到更高计划后 → 放行（上限按 active 计划重算）", async () => {
    const harness = makeHarness({
      handlers: repoHandlers(
        "o/private-r",
        {
          ...installationWithAccount,
          "/user/installations/42/repositories": repoListHandler([
            { fullName: "o/private-r", private: true },
            { fullName: "o/other", private: true },
          ]),
        },
        true,
      ),
      billingMode: "marketplace",
      planPrivateCaps: '{"1001":1,"1002":10}',
      seed: {
        marketplacePurchases: [
          {
            account_id: 583231,
            account_login: "octocat",
            plan_id: 1002,
            plan_name: "Enterprise",
            state: "active",
          },
        ],
        repos: [{ installation_id: 42, name: "o/other", enabled: 1 }],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ enabled: true }),
    );

    expect(res?.status).toBe(200);
    expect(harness.db.executed[0].args).toEqual([42, "o/private-r", 1]);
  });

  it("免费档（无购买行，cap = 0）→ 任何私有仓库都 429", async () => {
    const harness = makeHarness({
      handlers: repoHandlers(
        "o/private-r",
        {
          "/user/installations/42/repositories": repoListHandler([]),
        },
        true,
      ),
      billingMode: "marketplace",
      seed: {
        repos: [],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ enabled: true }),
    );

    expect(res?.status).toBe(429);
    expect(harness.db.executed).toHaveLength(0);
  });

  it("计费关闭时 FREE_PRIVATE_CAP 不生效（self-host 0 = 不限）", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/private-r", {}, true),
      freePrivateCap: "0",
      seed: {
        repos: [{ installation_id: 42, name: "o/other", enabled: 1 }],
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/o/private-r/settings",
      postJson({ enabled: true }),
    );

    expect(res?.status).toBe(200);
    expect(
      harness.fetchCalls.some((call) =>
        call.url.includes("/user/installations/42/repositories"),
      ),
    ).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* GET /api/repos/{owner}/{name}/stats                                         */
/* -------------------------------------------------------------------------- */

describe("GET /api/repos/{owner}/{name}/stats", () => {
  it("totals 聚合 + 最近 20 条 run / pull 映射 + reason 分布", async () => {
    const recent1h = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const recent2h = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const recent3h = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const stale = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();

    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: {
        runs: [
          {
            run_id: "run-1",
            installation_id: 42,
            repo: "o/r",
            trigger: "push",
            state: "done",
            images_optimized: 3,
            bytes_before: 10_240,
            bytes_after: 5_120,
            pr_number: 7,
            created_at: "2026-11-17T10:00:00Z",
            finished_at: "2026-11-17T10:00:05Z",
          },
          {
            run_id: "run-2",
            installation_id: 42,
            repo: "o/r",
            trigger: "schedule",
            state: "skipped_nochange",
            images_optimized: 0,
            bytes_before: 2_048,
            bytes_after: 2_048,
            pr_number: null,
            error: "scan_failed",
            created_at: "2026-11-16T10:00:00Z",
            finished_at: null,
          },
          {
            // 其他仓库的行必须被过滤掉。
            run_id: "run-other",
            installation_id: 42,
            repo: "o/other",
            trigger: "push",
            state: "done",
            bytes_before: 99_999,
            bytes_after: 1,
            created_at: "2026-11-17T11:00:00Z",
          },
        ],
        imageCache: [
          {
            installation_id: 42,
            repo: "o/r",
            path: "a.png",
            result_hash: "h1",
          },
          {
            installation_id: 42,
            repo: "o/r",
            path: "a.png",
            result_hash: "h1b",
          },
          {
            installation_id: 42,
            repo: "o/r",
            path: "b.png",
            result_hash: "h2",
          },
          {
            installation_id: 42,
            repo: "o/r",
            path: "c.png",
            result_hash: "h3",
          },
          {
            installation_id: 42,
            repo: "o/r",
            path: "d.png",
            result_hash: null,
          },
          {
            installation_id: 42,
            repo: "o/other",
            path: "e.png",
            result_hash: "h4",
          },
        ],
        runEvents: [
          {
            run_id: "run-1",
            ts: recent2h,
            event: "decision",
            reason: "not_smaller",
          },
          {
            run_id: "run-2",
            ts: recent1h,
            event: "decision",
            reason: "not_smaller",
          },
          {
            run_id: "run-1",
            ts: recent3h,
            event: "decision",
            reason: "cache_hit",
          },
          {
            // 30 天窗口外 → 必须被排除。
            run_id: "run-1",
            ts: stale,
            event: "decision",
            reason: "ignored",
          },
          {
            // 非 decision 事件 → 必须被排除。
            run_id: "run-1",
            ts: recent1h,
            event: "scan.end",
            reason: null,
          },
          {
            // 其他仓库的 run → 必须被排除。
            run_id: "run-other",
            ts: recent1h,
            event: "decision",
            reason: "container_channel",
          },
        ],
        pulls: [
          {
            installation_id: 42,
            repo: "o/r",
            pr_number: 7,
            branch: "imgbot",
            state: "open",
            opened_at: "2026-11-17T10:01:00Z",
            closed_at: null,
          },
          {
            installation_id: 42,
            repo: "o/r",
            pr_number: 6,
            branch: "imgbot-2",
            state: "merged",
            opened_at: "2026-11-10T10:01:00Z",
            closed_at: "2026-11-11T10:01:00Z",
            bytes_before: 4096,
            bytes_after: 2048,
            images: 2,
          },
          {
            installation_id: 42,
            repo: "o/r",
            pr_number: 5,
            branch: "imgbot",
            state: "closed",
            opened_at: "2026-11-09T10:01:00Z",
            closed_at: "2026-11-10T10:01:00Z",
          },
        ],
      },
    });

    const res = await callApi(harness, "/api/repos/o/r/stats");
    expect(res?.status).toBe(200);

    const body = (await res?.json()) as RepoStats;
    expect(body.totals).toEqual({
      bytesBefore: 12_288,
      bytesAfter: 7_168,
      savedKb: 5,
      mergedSavedKb: 2,
      mergedPulls: 1,
      closedPulls: 1,
      pullAcceptancePct: 50,
      imagesOptimized: 3,
      runs: 2,
    });

    expect(body.recentRuns).toEqual([
      {
        runId: "run-1",
        state: "done",
        trigger: "push",
        imagesOptimized: 3,
        savedKb: 5,
        createdAt: "2026-11-17T10:00:00Z",
        prNumber: 7,
        error: null,
        durationMs: 5_000,
      },
      {
        runId: "run-2",
        state: "skipped_nochange",
        trigger: "schedule",
        imagesOptimized: 0,
        savedKb: 0,
        createdAt: "2026-11-16T10:00:00Z",
        prNumber: null,
        error: "scan_failed",
        durationMs: null,
      },
    ]);

    expect(body.reasonsWindowDays).toBe(30);
    // 按次数倒序；同次数按 reason 升序。stale 事件、非 decision、其他仓库都被排除。
    expect(body.reasons).toEqual([
      {
        reason: "not_smaller",
        count: 2,
        granularity: "image",
        lastSeenAt: recent1h,
      },
      {
        reason: "cache_hit",
        count: 1,
        granularity: "run",
        lastSeenAt: recent3h,
      },
    ]);

    expect(body.pulls).toEqual([
      {
        prNumber: 7,
        branch: "imgbot",
        state: "open",
        openedAt: "2026-11-17T10:01:00Z",
        closedAt: null,
      },
      {
        prNumber: 6,
        branch: "imgbot-2",
        state: "merged",
        openedAt: "2026-11-10T10:01:00Z",
        closedAt: "2026-11-11T10:01:00Z",
      },
      {
        prNumber: 5,
        branch: "imgbot",
        state: "closed",
        openedAt: "2026-11-09T10:01:00Z",
        closedAt: "2026-11-10T10:01:00Z",
      },
    ]);
  });

  it("无历史 → 零值统计", async () => {
    const harness = makeHarness({ handlers: repoHandlers("o/r") });

    const res = await callApi(harness, "/api/repos/o/r/stats");
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({
      totals: {
        bytesBefore: 0,
        bytesAfter: 0,
        savedKb: 0,
        mergedSavedKb: 0,
        mergedPulls: 0,
        closedPulls: 0,
        pullAcceptancePct: null,
        imagesOptimized: 0,
        runs: 0,
      },
      recentRuns: [],
      pulls: [],
      reasons: [],
      reasonsWindowDays: 30,
    });
  });

  it("仓库不可见 → 403", async () => {
    const harness = makeHarness({
      handlers: {
        "/repos/o/r": () => jsonResponse({ message: "Not Found" }, 404),
      },
    });
    const res = await callApi(harness, "/api/repos/o/r/stats");
    expect(res?.status).toBe(403);
  });
});

/* -------------------------------------------------------------------------- */
/* 路径编码                                                                    */
/* -------------------------------------------------------------------------- */

describe("路径编码", () => {
  it("owner/name 走 decodeURIComponent 后再打 GitHub", async () => {
    const harness = makeHarness({
      handlers: {
        "/repos/my%20org/my%20repo": () =>
          jsonResponse({ full_name: "my org/my repo", private: false }),
        "/repos/my%20org/my%20repo/installation": () => jsonResponse({ id: 7 }),
      },
    });

    const res = await callApi(
      harness,
      "/api/repos/my%20org/my%20repo/optimize",
      { method: "POST" },
    );

    expect(res?.status).toBe(202);
    expect(harness.lock.calls[0].name).toBe("repo:7/my org/my repo");
    expect(harness.lock.calls[0].desc.repo).toBe("my org/my repo");
  });
});

describe("手动触发的 60s 冷却（§13.7 生产验收）", () => {
  const run = (finishedAt: string | null) => ({
    run_id: "run-1",
    installation_id: 42,
    repo: "o/r",
    trigger: "manual",
    state: "skipped_nochange",
    created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    finished_at: finishedAt,
  });

  it("上一次 manual run 刚结束 → 429 + retryAfterSeconds，且不启动 run", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: { runs: [run(new Date(Date.now() - 10_000).toISOString())] },
    });

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });

    expect(res?.status).toBe(429);
    expect(res?.headers.get("retry-after")).toBeTruthy();
    const body = (await res?.json()) as {
      error: string;
      retryAfterSeconds: number;
    };
    expect(body.error).toBe("cooldown");
    expect(body.retryAfterSeconds).toBeGreaterThan(40);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(50);
    expect(harness.lock.calls).toHaveLength(0);
  });

  it("上一次 manual run 结束超过 60s → 正常 202", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: { runs: [run(new Date(Date.now() - 120_000).toISOString())] },
    });

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });

    expect(res?.status).toBe(202);
    const body = (await res?.json()) as { cooldownSeconds: number };
    expect(body.cooldownSeconds).toBe(60);
    expect(harness.lock.calls).toHaveLength(1);
  });

  it("仍在跑的那一轮（finished_at 为空）→ 不判冷却，交给并发锁合并", async () => {
    const harness = makeHarness({
      handlers: repoHandlers("o/r"),
      seed: { runs: [run(null)] },
    });

    const res = await callApi(harness, "/api/repos/o/r/optimize", {
      method: "POST",
    });

    expect(res?.status).toBe(202);
    expect(harness.lock.calls).toHaveLength(1);
  });
});
