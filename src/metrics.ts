/**
 * 业务指标聚合（DESIGN §15.5 / §15.6）。
 *
 * 两个消费者共用同一套口径：
 *   - `GET /ops/metrics?days=N`：按需查询；
 *   - 03:00 cron 的 `metrics.daily`：把昨天一行写进日志，供 Grafana / R2 长期趋势。
 *
 * 数据边界：`runs` / `pulls` 保留 365 天，`run_events` 只留 90 天。所以 `days`
 * 夹到 [1, 90]；reasons / phase 延迟 / container / cache 指标都受这个窗口限制。
 */
import { createLog } from "./log";
import type { Env } from "./types";

export const METRICS_DEFAULT_DAYS = 30;
export const METRICS_MAX_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface DailyMetricRow {
  day: string;
  runs: number;
  completed: number;
  failed: number;
  skipped: number;
  other: number;
  imagesOptimized: number;
  bytesBefore: number;
  bytesAfter: number;
  prsOpened: number;
  prsMerged: number;
  prsClosed: number;
}

export interface ReasonMetricRow {
  reason: string;
  count: number;
}

export interface PhaseLatencyRow {
  phase: string;
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface MetricsSnapshot {
  days: number;
  since: string;
  generatedAt: string;
  totals: {
    runs: number;
    completed: number;
    failed: number;
    skipped: number;
    other: number;
    imagesOptimized: number;
    bytesBefore: number;
    bytesAfter: number;
    proposedSavedBytes: number;
    prsOpened: number;
    prsMerged: number;
    prsClosed: number;
    openPulls: number;
  };
  daily: DailyMetricRow[];
  reasons: ReasonMetricRow[];
  phases: PhaseLatencyRow[];
  container: {
    runs: number;
    rescued: number;
    inputBytes: number;
    outputBytes: number;
  };
  cache: {
    events: number;
    count: number;
    replayed: number;
    ownArtifact: number;
    negative: number;
  };
}

interface DailyRunRow {
  day: string;
  runs: number | null;
  completed: number | null;
  failed: number | null;
  skipped: number | null;
  other: number | null;
  images_optimized: number | null;
  bytes_before: number | null;
  bytes_after: number | null;
}

interface DailyPullRow {
  day: string;
  opened?: number | null;
  merged?: number | null;
  closed?: number | null;
}

interface PhaseDurationRow {
  phase: string | null;
  duration_ms: number | null;
}

interface DecisionPayloadRow {
  reason: string | null;
  payload: string | null;
}

interface CountNumberRow {
  n: number | null;
}

/**
 * 聚合窗口内的业务指标。`days` 是自然日数（含今天），返回的 `daily` 会补齐
 * 没有数据的日期，方便直接当趋势序列用。
 */
export async function collectMetrics(
  env: Env,
  options: { days?: number; nowMs?: number } = {},
): Promise<MetricsSnapshot> {
  const days = clampDays(options.days ?? METRICS_DEFAULT_DAYS);
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const todayStart = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const sinceMs = todayStart - (days - 1) * DAY_MS;
  const since = new Date(sinceMs).toISOString();

  const [
    runRows,
    openedRows,
    closedRows,
    openPulls,
    reasonRows,
    phaseRows,
    decisionRows,
  ] = await Promise.all([
    env.DB.prepare(
      "SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS runs, " +
        "SUM(CASE WHEN state IN ('done','pr_open') THEN 1 ELSE 0 END) AS completed, " +
        "SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed, " +
        "SUM(CASE WHEN state LIKE 'skipped_%' THEN 1 ELSE 0 END) AS skipped, " +
        "SUM(CASE WHEN state NOT IN ('done','pr_open','failed') " +
        "AND state NOT LIKE 'skipped_%' THEN 1 ELSE 0 END) AS other, " +
        "COALESCE(SUM(images_optimized), 0) AS images_optimized, " +
        "COALESCE(SUM(bytes_before), 0) AS bytes_before, " +
        "COALESCE(SUM(bytes_after), 0) AS bytes_after " +
        "FROM runs WHERE created_at >= ?1 GROUP BY day ORDER BY day",
    )
      .bind(since)
      .all<DailyRunRow>(),
    env.DB.prepare(
      "SELECT substr(opened_at, 1, 10) AS day, COUNT(*) AS opened " +
        "FROM pulls WHERE opened_at IS NOT NULL AND opened_at >= ?1 " +
        "GROUP BY day ORDER BY day",
    )
      .bind(since)
      .all<DailyPullRow>(),
    env.DB.prepare(
      "SELECT substr(closed_at, 1, 10) AS day, " +
        "SUM(CASE WHEN state = 'merged' THEN 1 ELSE 0 END) AS merged, " +
        "SUM(CASE WHEN state = 'closed' THEN 1 ELSE 0 END) AS closed " +
        "FROM pulls WHERE closed_at IS NOT NULL AND closed_at >= ?1 " +
        "GROUP BY day ORDER BY day",
    )
      .bind(since)
      .all<DailyPullRow>(),
    env.DB.prepare(
      "SELECT COUNT(*) AS n FROM pulls WHERE state = 'open'",
    ).first<CountNumberRow>(),
    env.DB.prepare(
      "SELECT e.reason AS reason, COUNT(*) AS count FROM run_events e " +
        "JOIN runs r ON r.run_id = e.run_id " +
        "WHERE e.event = 'decision' AND e.reason IS NOT NULL AND e.ts >= ?1 " +
        "GROUP BY e.reason ORDER BY count DESC",
    )
      .bind(since)
      .all<{ reason: string | null; count: number | null }>(),
    env.DB.prepare(
      "SELECT phase, duration_ms FROM run_events " +
        "WHERE event LIKE '%.end' AND duration_ms IS NOT NULL AND ts >= ?1",
    )
      .bind(since)
      .all<PhaseDurationRow>(),
    env.DB.prepare(
      "SELECT reason, payload FROM run_events " +
        "WHERE event = 'decision' AND reason IN ('container_channel','cache_hit') " +
        "AND ts >= ?1",
    )
      .bind(since)
      .all<DecisionPayloadRow>(),
  ]);

  const daily = buildDailySeries(sinceMs, todayStart);
  const byDay = new Map(daily.map((row) => [row.day, row]));

  for (const row of runRows.results ?? []) {
    const target = byDay.get(row.day);
    if (!target) continue;
    target.runs = num(row.runs);
    target.completed = num(row.completed);
    target.failed = num(row.failed);
    target.skipped = num(row.skipped);
    target.other = num(row.other);
    target.imagesOptimized = num(row.images_optimized);
    target.bytesBefore = num(row.bytes_before);
    target.bytesAfter = num(row.bytes_after);
  }

  for (const row of openedRows.results ?? []) {
    const target = byDay.get(row.day);
    if (target) target.prsOpened = num(row.opened);
  }

  for (const row of closedRows.results ?? []) {
    const target = byDay.get(row.day);
    if (!target) continue;
    target.prsMerged = num(row.merged);
    target.prsClosed = num(row.closed);
  }

  const totals = daily.reduce(
    (acc, row) => {
      acc.runs += row.runs;
      acc.completed += row.completed;
      acc.failed += row.failed;
      acc.skipped += row.skipped;
      acc.other += row.other;
      acc.imagesOptimized += row.imagesOptimized;
      acc.bytesBefore += row.bytesBefore;
      acc.bytesAfter += row.bytesAfter;
      acc.prsOpened += row.prsOpened;
      acc.prsMerged += row.prsMerged;
      acc.prsClosed += row.prsClosed;
      return acc;
    },
    {
      runs: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      other: 0,
      imagesOptimized: 0,
      bytesBefore: 0,
      bytesAfter: 0,
      prsOpened: 0,
      prsMerged: 0,
      prsClosed: 0,
    },
  );

  const container = { runs: 0, rescued: 0, inputBytes: 0, outputBytes: 0 };
  const cache = {
    events: 0,
    count: 0,
    replayed: 0,
    ownArtifact: 0,
    negative: 0,
  };
  for (const row of decisionRows.results ?? []) {
    const payload = parsePayload(row.payload);
    const value = payload as Record<string, unknown> | null;
    if (!value) continue;
    if (row.reason === "container_channel") {
      container.runs += 1;
      if (value.rescued === true) container.rescued += 1;
      container.inputBytes += num(value.input_bytes);
      container.outputBytes += num(value.output_bytes);
    } else if (row.reason === "cache_hit") {
      cache.events += 1;
      cache.count += num(value.count);
      cache.replayed += num(value.replayed);
      cache.ownArtifact += num(value.own_artifact);
      cache.negative += num(value.negative);
    }
  }

  return {
    days,
    since,
    generatedAt: new Date(nowMs).toISOString(),
    totals: {
      ...totals,
      proposedSavedBytes: totals.bytesBefore - totals.bytesAfter,
      openPulls: num(openPulls?.n),
    },
    daily,
    reasons: (reasonRows.results ?? [])
      .filter(
        (row): row is { reason: string; count: number | null } =>
          typeof row.reason === "string",
      )
      .map((row) => ({ reason: row.reason, count: num(row.count) })),
    phases: buildPhaseLatency(phaseRows.results ?? []),
    container,
    cache,
  };
}

/**
 * 03:00 cron：把昨天的汇总写成一条 `metrics.daily`。无论有没有活动都发，
 * 这样 Grafana / R2 里每天都有点，趋势不会断。
 */
export async function reportDailyMetrics(
  env: Env,
  nowMs = Date.now(),
): Promise<void> {
  const log = createLog();
  try {
    // days=2 → daily[0] 是昨天（since = 今天 00:00 - 1 天）。
    const snapshot = await collectMetrics(env, { days: 2, nowMs });
    const yesterday = snapshot.daily[0];
    if (!yesterday) return;
    log.info({
      event: "metrics.daily",
      day: yesterday.day,
      runs: yesterday.runs,
      completed: yesterday.completed,
      failed: yesterday.failed,
      skipped: yesterday.skipped,
      other: yesterday.other,
      images_optimized: yesterday.imagesOptimized,
      bytes_before: yesterday.bytesBefore,
      bytes_after: yesterday.bytesAfter,
      proposed_saved_bytes: yesterday.bytesBefore - yesterday.bytesAfter,
      prs_opened: yesterday.prsOpened,
      prs_merged: yesterday.prsMerged,
      prs_closed: yesterday.prsClosed,
      open_pulls: snapshot.totals.openPulls,
    });
  } catch (err) {
    // 指标失败不能连坐 03:00 的巡检与保留策略。
    log.warn({ event: "metrics.daily_failed", err });
  }
}

function clampDays(days: number): number {
  if (!Number.isFinite(days)) return METRICS_DEFAULT_DAYS;
  return Math.min(METRICS_MAX_DAYS, Math.max(1, Math.floor(days)));
}

/** 生成从 sinceMs 到 todayStart（含）的 UTC 日期骨架。 */
function buildDailySeries(
  sinceMs: number,
  todayStart: number,
): DailyMetricRow[] {
  const rows: DailyMetricRow[] = [];
  for (let cursor = sinceMs; cursor <= todayStart; cursor += DAY_MS) {
    rows.push({
      day: new Date(cursor).toISOString().slice(0, 10),
      runs: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      other: 0,
      imagesOptimized: 0,
      bytesBefore: 0,
      bytesAfter: 0,
      prsOpened: 0,
      prsMerged: 0,
      prsClosed: 0,
    });
  }
  return rows;
}

function buildPhaseLatency(rows: PhaseDurationRow[]): PhaseLatencyRow[] {
  const buckets = new Map<string, number[]>();
  for (const row of rows) {
    if (typeof row.phase !== "string") continue;
    const duration = row.duration_ms;
    if (typeof duration !== "number" || !Number.isFinite(duration)) continue;
    const bucket = buckets.get(row.phase);
    if (bucket) bucket.push(duration);
    else buckets.set(row.phase, [duration]);
  }

  return [...buckets.entries()]
    .map(([phase, values]) => {
      const sorted = values.slice().sort((a, b) => a - b);
      return {
        phase,
        count: sorted.length,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        maxMs: sorted[sorted.length - 1] ?? 0,
      };
    })
    .sort((a, b) => b.count - a.count || a.phase.localeCompare(b.phase));
}

/** nearest-rank（sorted 升序）；空数组返回 0。 */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parsePayload(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
