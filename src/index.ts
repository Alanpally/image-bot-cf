/**
 * Worker 入口接线（DESIGN.md §3.1 / §3.2）。
 *
 *   fetch     POST /api/hook → ingress（HMAC + delivery 去重 + 入队）
 *             GET  /healthz  → 200 `ok`（wrangler dev / 探活）
 *             **所有响应统一挂安全头**（security.ts：CSP / nosniff / DENY …）
 *   queue     router 消费者 → RepoLock 漏斗 → Workflow（§5.4）
 *             router-dlq 消费者 → D1 `dead_letters`（只留证据，不再重试）
 *   scheduled 30min 卡死 PR 巡检 + 每日 schedule 重优化 / 保留策略清理（§2.4）
 */
import type { Env, RunDescriptor } from "./types";
import { handleWebhook } from "./ingress/webhook";
import { handleOps } from "./ops";
import { handleAuthRoute } from "./dashboard/auth";
import { handleApiRoute } from "./dashboard/api";
import {
  CRON_PR_POISON,
  CRON_SCHEDULE,
  runPrPoisonSweep,
  runScheduleSweep,
} from "./ingress/scheduled";
import { withSecurityHeaders } from "./security";
import { configureGithubApiBase } from "./github/http";
import {
  DEAD_LETTER_QUEUE,
  handleDeadLetterBatch,
  pruneExpired,
  reapStaleRuns,
  reportHealth,
} from "./maintenance";
import { createLog } from "./log";
import { reportDailyMetrics } from "./metrics";

const log = createLog();

import { instrumentWorkflowWithSentry, withSentry } from "@sentry/cloudflare";
import { OptimizeRun as OptimizeRunWorkflow } from "./workflow/optimize-run";
import { sentryOptions } from "./sentry";

export { RepoLock } from "./do/repo-lock";
// §15：只包异常捕获；step 最终失败由 instrumentWorkflowWithSentry 上报。
// 单测仍可直接从 workflow/optimize-run 导入未包装的类。
export const OptimizeRun = instrumentWorkflowWithSentry(
  (env) => sentryOptions(env),
  OptimizeRunWorkflow,
);
export { ImageContainer } from "./container/image-container";

export default withSentry((env) => sentryOptions(env), {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    // 本地 e2e / GHES 可把 REST 基址指到假服务；未配置时保持 api.github.com。
    configureGithubApiBase(env.GITHUB_API_BASE);
    // P0 加固：API / OAuth / 静态资产的**所有**响应统一挂安全头。
    return withSecurityHeaders(await dispatch(request, env, ctx));
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    // 一个 Worker 挂多个 consumer（router + router-dlq）：按批次队列名分派。
    if (isDeadLetterQueue(batch.queue)) {
      await handleDeadLetterBatch(batch, env);
      return;
    }
    await handleRouterBatch(batch as MessageBatch<RunDescriptor>, env);
  },

  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    // §2.4：两个 cron 分工明确，按 event.cron 分派（wrangler.jsonc triggers）。
    if (event.cron === CRON_PR_POISON) {
      ctx.waitUntil(
        runPrPoisonSweep(env).catch((error) => {
          log.error({
            event: "cron.pr_poison_sweep_failed",
            msg: "pr poison sweep failed",
            err: error,
          });
        }),
      );
      // §15.6 业务自检 + 卡死 run 自愈：先报后收，二者内部都 catch。
      ctx.waitUntil(reportHealth(env).then(() => reapStaleRuns(env)));
      return;
    }

    if (event.cron === CRON_SCHEDULE) {
      ctx.waitUntil(
        runScheduleSweep(env).catch((error) => {
          log.error({
            event: "cron.schedule_sweep_failed",
            msg: "schedule sweep failed",
            err: error,
          });
        }),
      );
      // 保留策略：只在每日 03:00 的这条 cron 上跑（这条本身就是日频）。
      ctx.waitUntil(
        pruneExpired(env)
          .then((counts) => {
            log.info({
              event: "cron.prune_completed",
              msg: "retention prune",
              counts,
            });
          })
          .catch((error) => {
            log.error({
              event: "cron.prune_failed",
              msg: "retention prune failed",
              err: error,
            });
          }),
      );
      // 前一天的业务汇总：一条 metrics.daily 进日志（Grafana / R2），内部已 catch。
      ctx.waitUntil(reportDailyMetrics(env));
      return;
    }

    log.warn({
      event: "cron.unrecognized_schedule",
      cron: event.cron,
      msg: "unrecognized schedule",
    });
  },
});

/** DLQ 队列名判定（`router-dlq`；也容忍配置里的其他 `*-dlq`）。 */
function isDeadLetterQueue(queue: string): boolean {
  return queue === DEAD_LETTER_QUEUE || queue.endsWith("-dlq");
}

/** `router` 消费者：把描述符交给 RepoLock 漏斗。 */
async function handleRouterBatch(
  batch: MessageBatch<RunDescriptor>,
  env: Env,
): Promise<void> {
  // Queues 陷阱：任一消息抛出未捕获错误 → **整批**重试。
  // 因此每条消息独立 try/catch，成功/永久失败各自 ack。
  for (const msg of batch.messages) {
    let itemLog = createLog();
    try {
      const desc = msg.body;
      if (!isRunDescriptor(desc)) {
        itemLog.error({
          event: "queue.malformed_message",
          msg: "malformed message body, dropping",
          body: JSON.stringify(desc)?.slice(0, 500),
        });
        msg.ack();
        continue;
      }
      itemLog = createLog({ run_id: desc.run_id, repo: desc.repo });

      // §5.4 唯一入口漏斗：锁空闲 → 建实例；锁占用 → 防抖合并
      const stub = env.REPO_LOCK.getByName(
        `repo:${desc.installation_id}/${desc.repo}`,
      );
      const result = await stub.submit(desc);
      if (result.quotaExceeded) {
        // D10 配额：不启动、不重试（ack），运维看日志/仪表盘 429
        itemLog.warn({
          event: "queue.quota_exceeded",
          msg: "quota exceeded, dropping run",
        });
      } else {
        itemLog.info({
          event: "queue.dispatched",
          msg: "run submitted to the repo lock",
        });
      }
      msg.ack();
    } catch (error) {
      if (isRetryable(error)) {
        const attempts = Math.max(1, msg.attempts ?? 1);
        msg.retry({ delaySeconds: 30 * attempts });
      } else {
        // 不可重试：ack 掉，避免同一条消息打满 max_retries 进 DLQ
        itemLog.error({
          event: "queue.submit_failed",
          msg: "non-retryable submit failure, dropping",
          err: error,
        });
        msg.ack();
      }
    }
  }
}

/** 路由分派本体；`fetch` 只负责在结果上挂安全头。 */
async function dispatch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/api/hook") {
    // ctx 让合并删分支能在 202 之后继续跑（waitUntil）。
    return handleWebhook(request, env, ctx);
  }
  // §15.5 运维只读端点：独立 Bearer token，不接入仪表盘会话。
  if (url.pathname === "/ops" || url.pathname.startsWith("/ops/")) {
    return handleOps(request, env);
  }
  // P3 仪表盘：OAuth 三路由（/api/auth/*）
  const auth = await handleAuthRoute(env, request, url);
  if (auth) return auth;
  // P3 仪表盘：REST API（自带 401 守卫；未命中返回 null）
  const api = await handleApiRoute(env, request, url);
  if (api) return api;

  if (url.pathname === "/healthz" && request.method === "GET") {
    return new Response("ok", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  // 未命中路由：/api/* 一律 404 JSON（SPA 不兜给 API 语义）；其余才交资产层
  //（run_worker_first 现状下几乎不可达，仅防御 run_worker_first 扩宽的未来）。
  if (url.pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  return env.ASSETS.fetch(request);
}

function isRunDescriptor(value: unknown): value is RunDescriptor {
  if (value === null || typeof value !== "object") return false;
  const desc = value as Partial<Record<keyof RunDescriptor, unknown>>;
  return (
    typeof desc.run_id === "string" &&
    desc.run_id !== "" &&
    typeof desc.installation_id === "number" &&
    typeof desc.repo === "string" &&
    desc.repo !== "" &&
    typeof desc.trigger === "string" &&
    typeof desc.base_ref === "string"
  );
}

/**
 * 可重试判定：429 / 5xx / 网络与 DO 瞬时故障重试，其余（400/403/422 等）直接丢弃，
 * 防止一条坏消息无限重试把整批拖垮。
 */
function isRetryable(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const err = error as {
    status?: unknown;
    statusCode?: unknown;
    retryable?: unknown;
    name?: unknown;
    message?: unknown;
  };

  if (err.retryable === true) return true;
  if (err.retryable === false) return false;

  const status =
    typeof err.status === "number"
      ? err.status
      : typeof err.statusCode === "number"
        ? err.statusCode
        : null;
  if (status !== null)
    return status === 429 || (status >= 500 && status <= 599);

  const name = typeof err.name === "string" ? err.name : "";
  if (
    name === "TypeError" ||
    name === "NetworkError" ||
    name === "TimeoutError" ||
    name === "AbortError"
  ) {
    return true;
  }

  const message =
    typeof err.message === "string" ? err.message.toLowerCase() : "";
  return /network|timeout|timed out|rate limit|\b429\b|overloaded|internal error|reset|unavailable|temporar/.test(
    message,
  );
}
