import type { CloudflareOptions } from "@sentry/cloudflare";
import type { Env } from "./types";

/**
 * Sentry 窄口径接入（DESIGN §15，2026-12-05）：
 * 只捕获未捕获异常与 Workflow step 的最终失败，不采样 trace、不接管日志与
 * `run_events`。`SENTRY_DSN` 缺省时 SDK 自行禁用，本地/e2e 默认不上报。
 */
export function sentryOptions(env: Env): CloudflareOptions {
  return {
    dsn: env.SENTRY_DSN,
    // 窄口径 + 最小采集：只留异常堆栈，不收 header/cookie/query/body/局部变量。
    // webhook 请求体与 GitHub token 都不进 Sentry。
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: 0,
  };
}
