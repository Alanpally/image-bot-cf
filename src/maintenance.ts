/**
 * 保留策略 + DLQ 捕获（P0 加固，无 DESIGN 章节依赖，纯运维语义）。
 *
 * 两块职责，都是「不留无限增长的表」：
 *
 * 1. `pruneExpired(env, nowMs)` —— 每日 cron 命中时跑一次（`src/ingress/scheduled.ts`
 *    的 03:00 分支）。每条 DELETE 独立一条语句（D1 友好，单条失败不连坐），
 *    返回各表删除行数。时间比较用 ISO 字符串：D1 里所有时间列都是
 *    `toISOString()` 写的，字典序 = 时间序。
 *
 * 2. `handleDeadLetterBatch` —— `router-dlq` 消费者：队列重试耗尽的消息落
 *    `dead_letters`（含原始 body 与 attempts），只 console.error + ack，
 *    **不再重试**（进 DLQ 说明重试已无意义，留着证据给人看）。
 *
 * 表与列的来源：`db/schema.sql`。image_cache 的 `optimized_at` 是 TEXT（可空），
 * 因此只按它判定陈旧；NULL 行不动（无法判定年龄，且它们本就是无害的候选缓存）。
 */
import { createLog } from "./log";
import type { Env } from "./types";

const log = createLog();

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

const DAY_MS = 24 * 60 * 60 * 1000;

/** 各表保留窗口（天）。改这里就是改策略，正则/测试都按这些常量断言。 */
export const RETENTION_DAYS = {
  deliveries: 30,
  runs: 365,
  deadLetters: 90,
  imageCache: 180,
  /** `pulls` 与 `runs` 同窗：PRIVACY.md 把"run 历史 + PR 元数据"写作同一条保留期。 */
  pulls: 365,
  /**
   * §15.3：裁决语义的长期历史。90 天介于 `runs` 的 365 天与原始日志之间——
   * CF Workers Logs 7 天、Grafana 14 天都只能看"刚才发生了什么"，
   * 更早的"为什么这张图没动"只能查 `run_events`（DESIGN §15.4）。
   */
  runEvents: 90,
} as const;

/** DLQ 队列名（wrangler.jsonc `queues.consumers[].dead_letter_queue`）。 */
export const DEAD_LETTER_QUEUE = "router-dlq";

/** DLQ 落库时写的错误摘要：进 DLQ = 重试已用尽，没有可重试路径。 */
export const DEAD_LETTER_ERROR = "no retryable";

/* -------------------------------------------------------------------------- */
/* 保留策略                                                                    */
/* -------------------------------------------------------------------------- */

/** 各表删除行数（D1 `meta.changes`）。 */
export interface PruneCounts {
  sessions: number;
  deliveries: number;
  runs: number;
  deadLetters: number;
  imageCache: number;
  pulls: number;
  runEvents: number;
}

interface PruneSpec {
  /** `PruneCounts` 的键（也用于日志）。 */
  key: keyof PruneCounts;
  sql: string;
  /** SQL 绑定参数（时间界）。 */
  args: unknown[];
}

/**
 * 清理过期行；`nowMs` 显式传入便于测试（生产走 `Date.now()`）。
 *
 * 单条 DELETE 失败（例如远端 DDL 尚未应用导致 `dead_letters` 不存在）只记日志
 * 并记 0，不影响其他表——否则一次 DDL 滞后会让整个保留策略停摆。
 */
export async function pruneExpired(
  env: Env,
  nowMs: number = Date.now(),
): Promise<PruneCounts> {
  const counts: PruneCounts = {
    sessions: 0,
    deliveries: 0,
    runs: 0,
    deadLetters: 0,
    imageCache: 0,
    pulls: 0,
    runEvents: 0,
  };

  const specs: PruneSpec[] = [
    {
      key: "sessions",
      sql: "DELETE FROM sessions WHERE expires_at < ?",
      args: [new Date(nowMs).toISOString()],
    },
    {
      key: "deliveries",
      sql: "DELETE FROM deliveries WHERE received_at < ?",
      args: [cutoff(nowMs, RETENTION_DAYS.deliveries)],
    },
    {
      key: "runs",
      sql: "DELETE FROM runs WHERE created_at < ?",
      args: [cutoff(nowMs, RETENTION_DAYS.runs)],
    },
    {
      key: "deadLetters",
      sql: "DELETE FROM dead_letters WHERE received_at < ?",
      args: [cutoff(nowMs, RETENTION_DAYS.deadLetters)],
    },
    {
      // 只清「能判定年龄」的行：optimized_at 为 NULL 的历史行保留。
      key: "imageCache",
      sql: "DELETE FROM image_cache WHERE optimized_at IS NOT NULL AND optimized_at < ?",
      args: [cutoff(nowMs, RETENTION_DAYS.imageCache)],
    },
    {
      // PR 元数据与 runs 同窗（PRIVACY.md）。**open 行不删**：分片对账/巡检要按它
      // 判断"这个 PR 还开着"，删了会被当成已关闭。年龄用 closed_at，缺省回退 opened_at。
      // `merged` 当前没有写入点（见 DESIGN D23），`IN (…)` 里留着它只作前瞻兜底：
      // 万一将来开始记 merged，这里不必再改一次。
      key: "pulls",
      sql:
        "DELETE FROM pulls WHERE state IN ('closed', 'merged') " +
        "AND COALESCE(closed_at, opened_at) < ?",
      args: [cutoff(nowMs, RETENTION_DAYS.pulls)],
    },
    {
      // §15.3：`ts` 是 toISOString()，字典序 = 时间序（与 runs/deliveries 同口径）。
      key: "runEvents",
      sql: "DELETE FROM run_events WHERE ts < ?",
      args: [cutoff(nowMs, RETENTION_DAYS.runEvents)],
    },
  ];

  for (const spec of specs) {
    try {
      const result = await env.DB.prepare(spec.sql)
        .bind(...spec.args)
        .run();
      counts[spec.key] = result?.meta?.changes ?? 0;
    } catch (error) {
      log.error({
        event: "maintenance.prune_table_failed",
        table: spec.key,
        msg: "prune failed",
        err: error,
      });
    }
  }

  return counts;
}

function cutoff(nowMs: number, days: number): string {
  return new Date(nowMs - days * DAY_MS).toISOString();
}

/* -------------------------------------------------------------------------- */
/* DLQ 捕获                                                                    */
/* -------------------------------------------------------------------------- */

/** `dead_letters` 的一行（`id` 归 D1，`received_at` 由本模块生成）。 */
export interface DeadLetterEntry {
  queue: string;
  attempts: number | null;
  body: string;
  error: string;
}

const INSERT_DEAD_LETTER_SQL =
  "INSERT INTO dead_letters (queue, attempts, body, error, received_at) VALUES (?, ?, ?, ?, ?)";

/** 落一条 DLQ 记录（调用方决定失败语义）。 */
export async function recordDeadLetter(
  env: Env,
  entry: DeadLetterEntry,
  nowMs: number = Date.now(),
): Promise<void> {
  await env.DB.prepare(INSERT_DEAD_LETTER_SQL)
    .bind(
      entry.queue,
      entry.attempts,
      entry.body,
      entry.error,
      new Date(nowMs).toISOString(),
    )
    .run();
}

/** 消费者只需要的最小消息形状（便于用极简 fake 单测）。 */
export interface DeadLetterMessage {
  readonly attempts?: number;
  readonly body: unknown;
  ack(): void;
}

/** 同上：`MessageBatch` 的结构子集。 */
export interface DeadLetterBatch {
  readonly queue: string;
  readonly messages: ReadonlyArray<DeadLetterMessage>;
}

/**
 * `router-dlq` 消费者：逐条落库 + 日志 + ack。
 *
 * 落库失败也必须 ack（否则 DLQ 会再重试，而我们已无处可放证据）；
 * 只在日志里带上 body 摘要，避免静默丢弃。
 */
export async function handleDeadLetterBatch(
  batch: DeadLetterBatch,
  env: Env,
  nowMs: number = Date.now(),
): Promise<void> {
  for (const msg of batch.messages) {
    const body = describeBody(msg.body);
    try {
      await recordDeadLetter(
        env,
        {
          queue: batch.queue,
          attempts:
            typeof msg.attempts === "number" && Number.isFinite(msg.attempts)
              ? msg.attempts
              : null,
          body,
          error: DEAD_LETTER_ERROR,
        },
        nowMs,
      );
    } catch (error) {
      log.error({
        event: "queue.dlq_persist_failed",
        queue: batch.queue,
        msg: "failed to persist dead letter",
        err: error,
      });
    }
    log.error({
      event: "queue.dlq_exhausted",
      queue: batch.queue,
      attempts: msg.attempts ?? null,
      body: body.slice(0, 500),
      msg: "message exhausted retries",
    });
    msg.ack();
  }
}

/**
 * §15.6 业务自检：每 30 分钟巡检后跑一次，判「D1 才知道」的三件事——卡死的 run、
 * DLQ 积压、以及短时间内的 PR 开闸量。**条件为零时什么都不发**：Grafana 规则因此
 * 可以只写 `count > 0 in 15m`，且不会每 30 分钟往日志里塞"一切正常"。
 *
 * 与 `/ops/health` 同口径（同一个 30 分钟窗口）；区别只是这里推日志、那边按需查。
 */
export const STUCK_RUN_MS = 30 * 60 * 1000;
/** PR 开闸告警：1 小时内新开的 PR 数达到一次 run 的片数硬顶（20）。 */
export const PR_BURST_WINDOW_MS = 60 * 60 * 1000;
export const PR_BURST_THRESHOLD = 20;
/** D1 的 running 超过 2 小时视为僵死；DO 的 60 分钟租约只放锁，不会收尾 runs 行。 */
export const STALE_RUN_REAP_MS = 2 * 60 * 60 * 1000;
export const STALE_REAP_LIMIT = 20;

export async function reportHealth(
  env: Env,
  nowMs = Date.now(),
): Promise<void> {
  try {
    const stuckBefore = new Date(nowMs - STUCK_RUN_MS).toISOString();
    const stuck = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM runs WHERE state = 'running' AND created_at < ?1",
    )
      .bind(stuckBefore)
      .first<{ n: number }>();
    if ((stuck?.n ?? 0) > 0) {
      log.error({
        event: "health.stuck_run",
        msg: "runs stuck in running",
        count: stuck?.n ?? 0,
        window_ms: STUCK_RUN_MS,
      });
    }

    const dlq = await env.DB.prepare(
      "SELECT COUNT(*) AS n, MIN(received_at) AS oldest FROM dead_letters",
    ).first<{ n: number; oldest: string | null }>();
    if ((dlq?.n ?? 0) > 0) {
      log.error({
        event: "health.dlq_backlog",
        msg: "dead letters pending",
        count: dlq?.n ?? 0,
        oldest: dlq?.oldest ?? null,
      });
    }

    // 2026-12-02 清理事故：一次 scoped 配置恢复一口气开了 20 个 PR。20 正好是
    // MAX_PR_SHARDS（一次 run 的片数硬顶），到线就提示人工确认是"满片波次"还是事故。
    const burstSince = new Date(nowMs - PR_BURST_WINDOW_MS).toISOString();
    const burst = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM pulls WHERE opened_at >= ?1",
    )
      .bind(burstSince)
      .first<{ n: number }>();
    if ((burst?.n ?? 0) >= PR_BURST_THRESHOLD) {
      log.warn({
        event: "health.pr_burst",
        msg: "too many PRs opened in the last hour",
        count: burst?.n ?? 0,
        threshold: PR_BURST_THRESHOLD,
        window_ms: PR_BURST_WINDOW_MS,
      });
    }
  } catch (err) {
    // 自检自身失败不能连坐巡检：只留一条 warn。
    log.warn({ event: "health.check_failed", err });
  }
}

/**
 * 卡死 run 自愈：`running` 超过 2 小时的行标 `failed` 并释放 RepoLock。
 *
 * 为什么需要：`RepoLock` 的 60 分钟租约 alarm 只负责放锁/转正 pending，不会改
 * `runs.state`；如果 Workflow 真的僵死，D1 会永远停在 `running`，`/ops/health`
 * 与 `health.stuck_run` 每 30 分钟报一次，仪表盘也一直显示在跑。
 *
 * 只更新仍为 `running` 且仍早于 cutoff 的行（防止与刚收尾的 run 竞态）；DO
 * `finish` 自身按 current run_id 幂等，陈旧调用不会误伤新 run。
 */
export async function reapStaleRuns(
  env: Env,
  nowMs = Date.now(),
): Promise<void> {
  const cutoff = new Date(nowMs - STALE_RUN_REAP_MS).toISOString();
  const finishedAt = new Date(nowMs).toISOString();
  try {
    const rows = await env.DB.prepare(
      "SELECT run_id, installation_id, repo, created_at FROM runs " +
        "WHERE state = 'running' AND created_at < ?1 " +
        "ORDER BY created_at ASC LIMIT ?2",
    )
      .bind(cutoff, STALE_REAP_LIMIT)
      .all<{
        run_id: string;
        installation_id: number;
        repo: string;
        created_at: string;
      }>();

    for (const row of rows.results ?? []) {
      const updated = await env.DB.prepare(
        "UPDATE runs SET state = 'failed', error = 'stale_lock_reaped', " +
          "finished_at = ?1 WHERE run_id = ?2 AND state = 'running' " +
          "AND created_at < ?3",
      )
        .bind(finishedAt, row.run_id, cutoff)
        .run();
      if ((updated.meta?.changes ?? 0) === 0) continue;

      let released = false;
      try {
        await env.REPO_LOCK.getByName(
          `repo:${row.installation_id}/${row.repo}`,
        ).finish(row.run_id);
        released = true;
      } catch (err) {
        log.warn({
          event: "health.stale_reap_finish_failed",
          run_id: row.run_id,
          repo: row.repo,
          msg: "failed to release repo lock for stale run",
          err,
        });
      }

      const ageMin = Math.max(
        0,
        Math.round((nowMs - Date.parse(row.created_at)) / 60_000),
      );
      log.warn({
        event: "health.stale_run_reaped",
        run_id: row.run_id,
        repo: row.repo,
        age_min: ageMin,
        released,
        msg: "stale running run marked failed",
      });
    }
  } catch (err) {
    log.warn({ event: "health.stale_reap_failed", err });
  }
}

/** body 转字符串：原本就是字符串就照抄，否则 JSON（不可序列化再退 String）。 */
function describeBody(body: unknown): string {
  if (typeof body === "string") return body;
  try {
    const json = JSON.stringify(body);
    if (typeof json === "string") return json;
  } catch {
    // 循环引用等：退回 String()。
  }
  return String(body);
}
