/**
 * 只读运维端点（DESIGN.md §15.5）。
 *
 *   GET /ops/run/:id  → { run, events[], pulls[], truncated }
 *   GET /ops/health   → { stuck[], dlq{count,oldest}, lastRun, generatedAt }
 *
 * 鉴权只用 `Authorization: Bearer ${OPS_TOKEN}`。token 未配置、缺失、格式错或
 * 不匹配一律 404——不区分 401/404，避免被用来探测端点是否存在。**token 不从
 * URL 读**（会落进 CF 访问日志）。
 *
 * 这里只做查询与序列化；裁决语义在 `run_events`（另一条 lane 写入）。
 */
import type { Env } from "./types";
import { createLog } from "./log";

const log = createLog();

/** 单次最多回多少条事件（超过就只回最后这么多行）。 */
const EVENT_LIMIT = 500;
/** 单次最多回多少个 PR。 */
const PULL_LIMIT = 20;
/** stuck 判定窗口：与每 30 分钟的卡死 PR 巡检同口径。 */
const STUCK_WINDOW_MS = 30 * 60 * 1000;

interface RunRow {
  run_id: string;
  installation_id: number;
  repo: string;
  [field: string]: unknown;
}

type EventRow = Record<string, unknown>;
type PullRow = Record<string, unknown>;

export async function handleOps(request: Request, env: Env): Promise<Response> {
  if (!isAuthorized(request, env.OPS_TOKEN)) return notFound();
  if (request.method !== "GET") return notFound();

  const url = new URL(request.url);
  if (url.pathname === "/ops/health") return getHealth(env);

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
