/**
 * 只读运维端点（DESIGN.md §15.5）。
 *
 *   GET /ops/run/:id               → { run, events[], pulls[], truncated }
 *   GET /ops/health                → { stuck[], dlq{count,oldest}, lastRun, generatedAt }
 *   GET /ops/recent                → { runs[], limit, state, generatedAt }
 *   GET /ops/repo/:owner/:repo     → { repo, found, totals, runs[], pulls[], pullCounts[], reasons[], windowDays, generatedAt }
 *   GET /ops/pr/:owner/:repo/:num  → { repo, pr_number, pull, runs[], generatedAt }
 *   GET /ops/metrics?days=30       → { totals, daily[], reasons[], phases[], container, cache, ... }
 *
 * 鉴权只用 `Authorization: Bearer ${OPS_TOKEN}`。token 未配置、缺失、格式错或
 * 不匹配一律 404——不区分 401/404，避免被用来探测端点是否存在。**token 不从
 * URL 读**（会落进 CF 访问日志）。
 *
 * 这里只做查询与序列化；裁决语义在 `run_events`（另一条 lane 写入）。
 */
import type { Env } from "./types";
import { createLog } from "./log";
import {
  METRICS_DEFAULT_DAYS,
  METRICS_MAX_DAYS,
  collectMetrics,
} from "./metrics";

const log = createLog();

/** 单次最多回多少条事件（超过就只回最后这么多行）。 */
const EVENT_LIMIT = 500;
/** 单次最多回多少个 PR。 */
const PULL_LIMIT = 20;
/** stuck 判定窗口：与每 30 分钟的卡死 PR 巡检同口径。 */
const STUCK_WINDOW_MS = 30 * 60 * 1000;

/** `/ops/recent` 默认/上限。 */
const RECENT_DEFAULT_LIMIT = 50;
const RECENT_MAX_LIMIT = 200;
/** `/ops/repo` 返回的最近 runs / pulls 条数。 */
const REPO_RUN_LIMIT = 20;
const REPO_PULL_LIMIT = 20;
/** `/ops/repo` 的 reason 直方图默认/上限窗口（`run_events` 只留 90 天）。 */
const REPO_DEFAULT_DAYS = 30;
const REPO_MAX_DAYS = 90;
/** `/ops/pr` 返回的最近 runs 条数。 */
const PR_RUN_LIMIT = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

interface RunRow {
  run_id: string;
  installation_id: number;
  repo: string;
  [field: string]: unknown;
}

type EventRow = Record<string, unknown>;
type PullRow = Record<string, unknown>;
type DbRow = Record<string, unknown>;

interface RepoTotalsRow {
  run_count: number | null;
  images_optimized: number | null;
  bytes_before: number | null;
  bytes_after: number | null;
  last_run_at: string | null;
}

interface ReasonCountRow {
  reason: string | null;
  count: number;
}

interface PullStateCountRow {
  state: string | null;
  count: number;
}

export async function handleOps(request: Request, env: Env): Promise<Response> {
  if (!isAuthorized(request, env.OPS_TOKEN)) return notFound();
  if (request.method !== "GET") return notFound();

  const url = new URL(request.url);
  if (url.pathname === "/ops/health") return getHealth(env);
  if (url.pathname === "/ops/recent") return getRecent(env, url);
  if (url.pathname === "/ops/metrics") return getMetrics(env, url);
  if (url.pathname.startsWith("/ops/repo/")) return getRepo(env, url);
  if (url.pathname.startsWith("/ops/pr/")) return getPr(env, url);

  if (url.pathname.startsWith("/ops/run/")) {
    const raw = url.pathname.slice("/ops/run/".length);
    // 只接受单段 id；`/ops/run/` 或 `/ops/run/a/b` 都不是合法路由。
    if (raw === "" || raw.includes("/")) return notFound();
    let runId: string;
    try {
      runId = decodeURIComponent(raw);
    } catch {
      return notFound();
    }
    return getRun(env, runId);
  }

  return notFound();
}

async function getRun(env: Env, runId: string): Promise<Response> {
  try {
    const run = await env.DB.prepare("SELECT * FROM runs WHERE run_id = ?1")
      .bind(runId)
      .first<RunRow>();
    if (!run) return notFound();

    // 多取一条用来判定「是否还有更早的行」；返回时仍最多 500 条。
    const eventsDesc = await env.DB.prepare(
      "SELECT * FROM run_events WHERE run_id = ?1 ORDER BY ts DESC LIMIT 501",
    )
      .bind(runId)
      .all<EventRow>();
    const truncated = eventsDesc.results.length > EVENT_LIMIT;
    const events = (
      truncated ? eventsDesc.results.slice(0, EVENT_LIMIT) : eventsDesc.results
    )
      .slice()
      .reverse();

    // 只回**本条 run 相关**的 PR（契约：确认"这轮有没有开 PR"）。仓内历史 PR 属
    // 仪表盘 stats 的职责，放这里会把 skipped 的 run 也凑出 20 条噪音。
    const pulls = await env.DB.prepare(
      "SELECT * FROM pulls WHERE installation_id = ?1 AND repo = ?2 " +
        "AND (pr_number = ?3 OR opened_at >= ?4) " +
        `ORDER BY pr_number DESC LIMIT ${PULL_LIMIT}`,
    )
      .bind(run.installation_id, run.repo, run.pr_number ?? -1, run.created_at)
      .all<PullRow>();

    return jsonResponse({
      run,
      events,
      pulls: pulls.results,
      truncated,
    });
  } catch (err) {
    log.error({ event: "ops.query_failed", err });
    return jsonResponse({ error: "query_failed" }, 500);
  }
}

async function getHealth(env: Env): Promise<Response> {
  try {
    const now = Date.now();
    const stuckBefore = new Date(now - STUCK_WINDOW_MS).toISOString();

    const stuck = await env.DB.prepare(
      "SELECT run_id, repo, created_at FROM runs " +
        "WHERE state = 'running' AND created_at < ?1 " +
        "ORDER BY created_at ASC LIMIT 20",
    )
      .bind(stuckBefore)
      .all<Record<string, unknown>>();

    const dlq = await env.DB.prepare(
      "SELECT COUNT(*) AS count, MIN(received_at) AS oldest FROM dead_letters",
    ).first<{ count: number; oldest: string | null }>();

    const last = await env.DB.prepare(
      "SELECT run_id, state, created_at FROM runs " +
        "ORDER BY created_at DESC LIMIT 1",
    ).first<{ run_id: string; state: string; created_at: string }>();

    return jsonResponse({
      stuck: stuck.results,
      dlq: {
        count: dlq?.count ?? 0,
        oldest: dlq?.oldest ?? null,
      },
      lastRun: last
        ? {
            run_id: last.run_id,
            state: last.state,
            created_at: last.created_at,
            age_ms: ageMs(last.created_at, now),
          }
        : null,
      generatedAt: new Date(now).toISOString(),
    });
  } catch (err) {
    log.error({ event: "ops.query_failed", err });
    return jsonResponse({ error: "query_failed" }, 500);
  }
}

/**
 * 最近 run 列表：先看到失败/跳过，再决定点哪个 run。
 * `state` 是精确匹配（`failed`、`skipped_guard`…），`limit` 夹到 [1, 200]。
 */
async function getRecent(env: Env, url: URL): Promise<Response> {
  try {
    const limit = readBoundedInt(
      url.searchParams.get("limit"),
      RECENT_DEFAULT_LIMIT,
      1,
      RECENT_MAX_LIMIT,
    );
    if (limit === null) return badRequest("limit");

    const rawState = url.searchParams.get("state");
    const state = rawState === null ? null : rawState.trim() || null;
    if (state !== null && state.length > 40) return badRequest("state");

    const sql =
      "SELECT run_id, installation_id, repo, trigger, state, pr_number, " +
      "images_total, images_optimized, bytes_before, bytes_after, error, " +
      "created_at, finished_at FROM runs" +
      (state === null ? "" : " WHERE state = ?1") +
      ` ORDER BY created_at DESC LIMIT ${limit}`;
    const statement = env.DB.prepare(sql);
    const rows =
      state === null
        ? await statement.all<DbRow>()
        : await statement.bind(state).all<DbRow>();

    return jsonResponse({
      runs: rows.results ?? [],
      limit,
      state,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    log.error({ event: "ops.query_failed", err });
    return jsonResponse({ error: "query_failed" }, 500);
  }
}

/** 按天汇总的业务指标；与 03:00 的 `metrics.daily` 共用 `collectMetrics`。 */
async function getMetrics(env: Env, url: URL): Promise<Response> {
  try {
    const days = readBoundedInt(
      url.searchParams.get("days"),
      METRICS_DEFAULT_DAYS,
      1,
      METRICS_MAX_DAYS,
    );
    if (days === null) return badRequest("days");
    return jsonResponse(await collectMetrics(env, { days }));
  } catch (err) {
    log.error({ event: "ops.query_failed", err });
    return jsonResponse({ error: "query_failed" }, 500);
  }
}

/**
 * 仓库总览：最近 runs、PR 状态分布、最近 PR、30 天 reason 直方图。
 * 用 repo 全名查询，不要求调用方知道 installation_id。
 */
async function getRepo(env: Env, url: URL): Promise<Response> {
  const segments = decodeSegments(url.pathname, "/ops/repo/", 2);
  if (!segments) return notFound();
  const repo = `${segments[0]}/${segments[1]}`;

  try {
    const days = readBoundedInt(
      url.searchParams.get("days"),
      REPO_DEFAULT_DAYS,
      1,
      REPO_MAX_DAYS,
    );
    if (days === null) return badRequest("days");
    const since = new Date(Date.now() - days * DAY_MS).toISOString();

    const [totals, runs, reasons, pullCounts, pulls] = await Promise.all([
      env.DB.prepare(
        "SELECT COUNT(*) AS run_count, " +
          "COALESCE(SUM(images_optimized), 0) AS images_optimized, " +
          "COALESCE(SUM(bytes_before), 0) AS bytes_before, " +
          "COALESCE(SUM(bytes_after), 0) AS bytes_after, " +
          "MAX(created_at) AS last_run_at FROM runs WHERE repo = ?1",
      )
        .bind(repo)
        .first<RepoTotalsRow>(),
      env.DB.prepare(
        "SELECT run_id, trigger, state, pr_number, images_total, " +
          "images_optimized, bytes_before, bytes_after, error, created_at, " +
          "finished_at FROM runs WHERE repo = ?1 " +
          `ORDER BY created_at DESC LIMIT ${REPO_RUN_LIMIT}`,
      )
        .bind(repo)
        .all<DbRow>(),
      env.DB.prepare(
        "SELECT e.reason AS reason, COUNT(*) AS count FROM run_events e " +
          "JOIN runs r ON r.run_id = e.run_id " +
          "WHERE r.repo = ?1 AND e.event = 'decision' " +
          "AND e.reason IS NOT NULL AND e.ts >= ?2 " +
          "GROUP BY e.reason ORDER BY count DESC",
      )
        .bind(repo, since)
        .all<ReasonCountRow>(),
      env.DB.prepare(
        "SELECT state, COUNT(*) AS count FROM pulls WHERE repo = ?1 " +
          "GROUP BY state ORDER BY state",
      )
        .bind(repo)
        .all<PullStateCountRow>(),
      env.DB.prepare(
        "SELECT pr_number, branch, state, opened_at, closed_at FROM pulls " +
          "WHERE repo = ?1 ORDER BY opened_at DESC " +
          `LIMIT ${REPO_PULL_LIMIT}`,
      )
        .bind(repo)
        .all<PullRow>(),
    ]);

    const runCount = totals?.run_count ?? 0;
    const bytesBefore = totals?.bytes_before ?? 0;
    const bytesAfter = totals?.bytes_after ?? 0;
    const pullCountRows = pullCounts.results ?? [];

    return jsonResponse({
      repo,
      found: runCount > 0 || pullCountRows.length > 0,
      totals: {
        runs: runCount,
        imagesOptimized: totals?.images_optimized ?? 0,
        bytesBefore,
        bytesAfter,
        proposedSavedBytes: bytesBefore - bytesAfter,
        lastRunAt: totals?.last_run_at ?? null,
      },
      runs: runs.results ?? [],
      pulls: pulls.results ?? [],
      pullCounts: pullCountRows,
      reasons: reasons.results ?? [],
      windowDays: days,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    log.error({ event: "ops.query_failed", err });
    return jsonResponse({ error: "query_failed" }, 500);
  }
}

/**
 * 按 PR 反查：用户在 GitHub 上给一个 PR 链接时，直接定位 opening/updating run，
 * 不用从 PR body 里抠 `<!-- imgbot-run: … -->` 隐藏标记。
 */
async function getPr(env: Env, url: URL): Promise<Response> {
  const segments = decodeSegments(url.pathname, "/ops/pr/", 3);
  if (!segments) return notFound();
  const [owner, name, rawNumber] = segments;
  const prNumber = parsePositiveInt(rawNumber);
  if (prNumber === null) return notFound();
  const repo = `${owner}/${name}`;

  try {
    const [pull, runs] = await Promise.all([
      env.DB.prepare("SELECT * FROM pulls WHERE repo = ?1 AND pr_number = ?2")
        .bind(repo, prNumber)
        .first<PullRow>(),
      env.DB.prepare(
        "SELECT run_id, trigger, state, pr_number, images_total, " +
          "images_optimized, bytes_before, bytes_after, error, created_at, " +
          "finished_at FROM runs WHERE repo = ?1 AND pr_number = ?2 " +
          `ORDER BY created_at DESC LIMIT ${PR_RUN_LIMIT}`,
      )
        .bind(repo, prNumber)
        .all<DbRow>(),
    ]);

    const runRows = runs.results ?? [];
    if (!pull && runRows.length === 0) return notFound();

    return jsonResponse({
      repo,
      pr_number: prNumber,
      pull,
      runs: runRows,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    log.error({ event: "ops.query_failed", err });
    return jsonResponse({ error: "query_failed" }, 500);
  }
}

/** 把 `/ops/<prefix>/a/b` 拆成恰好 expected 段并解码；不合法 → null。 */
function decodeSegments(
  pathname: string,
  prefix: string,
  expected: number,
): string[] | null {
  const raw = pathname.slice(prefix.length);
  if (raw === "") return null;
  const parts = raw.split("/");
  if (parts.length !== expected) return null;

  const decoded: string[] = [];
  for (const part of parts) {
    if (part === "") return null;
    try {
      decoded.push(decodeURIComponent(part));
    } catch {
      return null;
    }
  }
  return decoded;
}

/** 仅接受十进制正整数（PR 号）。 */
function parsePositiveInt(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** 缺省 → fallback；非数字 → null；数字夹到 [min, max]。 */
function readBoundedInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return null;
  return Math.min(max, Math.max(min, value));
}

function ageMs(createdAt: string, now: number): number | null {
  const parsed = Date.parse(createdAt);
  return Number.isNaN(parsed) ? null : now - parsed;
}

/** 定长比较：长度不同也把两边都走完，避免按首字节提前返回。 */
function timingSafeEqual(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function isAuthorized(request: Request, expected: string | undefined): boolean {
  if (!expected) return false;
  const header = request.headers.get("authorization");
  if (!header) return false;
  // scheme 大小写不敏感（RFC 7235）；token 本体按原样比较。
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  return timingSafeEqual(match[1], expected);
}

function notFound(): Response {
  return jsonResponse({ error: "not_found" }, 404);
}

function badRequest(field: string): Response {
  return jsonResponse({ error: "bad_request", field }, 400);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
