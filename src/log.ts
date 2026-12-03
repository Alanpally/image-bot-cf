/**
 * 结构化日志（DESIGN §15.2）。
 *
 * 两条硬约束：
 * 1. **传对象给 console.\***——Workers Logs 会把对象的 key 建索引，成为可 Filter/Group By
 *    的字段；`JSON.stringify` 之后只剩全文检索。
 * 2. **`event` 必填且稳定**：`<phase>.start|end|error` / `decision` / `health.*`。查询、告警
 *    规则都建在它上面，改名字等于改契约。
 *
 * `decision` 的 `rejected`/`skipped` 是正常路径（`info`），不是 `error`。
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

/** 与 DESIGN §15.2 的 phase 名单一致；新增前先改文档。 */
export type Phase =
  | "ingress"
  | "queue"
  | "lock"
  | "config"
  | "scan"
  | "optimize"
  | "commit"
  | "pr"
  | "report"
  | "finish";

export interface LogFields {
  /** 稳定事件名，见文件头。 */
  event: string;
  /** 关联键（GLOSSARY: correlation key）；`health.*` 可缺省。 */
  run_id?: string;
  repo?: string;
  phase?: Phase;
  /** 仅 `decision`：not_smaller|out_of_memory|too_large|unsupported|cache_hit|ignored|container_channel|pr_limit */
  reason?: string;
  /** 仅 `*.end`。 */
  duration_ms?: number;
  /** 人读的一句话；结构化字段优先，这句只给人看。 */
  msg?: string;
  /** 异常对象；会被规范化为 `{ name, message, stack }` 放在 `err` 下。 */
  err?: unknown;
  [field: string]: unknown;
}

export interface Logger {
  debug(fields: LogFields): void;
  info(fields: LogFields): void;
  warn(fields: LogFields): void;
  error(fields: LogFields): void;
}

/** 错误对象 `JSON.stringify` 出来是 `{}`，所以显式摊平成三个字段；栈只留前 4 行。 */
function shapeError(err: unknown): Record<string, unknown> | undefined {
  if (err === undefined) return undefined;
  const candidate = err as {
    name?: unknown;
    message?: unknown;
    stack?: unknown;
  } | null;
  if (candidate && typeof candidate.message === "string") {
    const shaped: Record<string, unknown> = {
      name: typeof candidate.name === "string" ? candidate.name : "Error",
      message: candidate.message,
    };
    if (typeof candidate.stack === "string") {
      shaped.stack = candidate.stack.split("\n").slice(0, 4).join("\n");
    }
    return shaped;
  }
  return { message: String(err) };
}

function writeRecord(level: LogLevel, record: Record<string, unknown>): void {
  // 动态取 console 方法：测试里 `vi.spyOn(console, "error")` 之后仍然能拦到。
  switch (level) {
    case "debug":
      console.debug(record);
      return;
    case "info":
      console.log(record);
      return;
    case "warn":
      console.warn(record);
      return;
    case "error":
      console.error(record);
      return;
  }
}

/**
 * 绑定上下文（`run_id` / `repo`）后返回 logger；不带上下文就直接 `createLog()`。
 * 调用点可以在单条日志里覆盖任何 base 字段。
 */ export function createLog(base: Omit<LogFields, "event"> = {}): Logger {
  const emit = (level: LogLevel, fields: LogFields): void => {
    const { err, ...rest } = fields;
    const record: Record<string, unknown> = { ...base, ...rest, level };
    const shaped = shapeError(err);
    if (shaped) record.err = shaped;
    writeRecord(level, record);
  };

  return {
    debug: (fields) => emit("debug", fields),
    info: (fields) => emit("info", fields),
    warn: (fields) => emit("warn", fields),
    error: (fields) => emit("error", fields),
  };
}

/**
 * 包住一个 phase：进 `phase.start`、出 `phase.end`（带 `duration_ms`）、抛 `phase.error` 后原样
 * 重抛。Workflow 的 `step.do` 包在里面即可拿到步级时间线，且不改重试语义。
 */
export async function timed<T>(
  log: Logger,
  phase: Phase,
  run: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  log.info({ event: `${phase}.start`, phase });
  try {
    const result = await run();
    log.info({
      event: `${phase}.end`,
      phase,
      duration_ms: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    log.error({
      event: `${phase}.error`,
      phase,
      duration_ms: Date.now() - startedAt,
      err: error,
    });
    throw error;
  }
}
