/**
 * `run_events` 写入器（DESIGN §7.1 / §15.3）。
 *
 * 事件是「为什么」的长期历史（90 天），不是日志副本：phase 的 start/end 每轮
 * 各一行，图级 `decision` 只记**非默认结果**（跳过/失败/过大/走容器通道）。
 *
 * 两条硬约束：
 * 1. 写入失败**不得影响 run**——`flush()` 永不抛，只降级为 `events.persist_failed` warn。
 * 2. 图级 decision 每 run 封顶 `MAX_DECISION_ROWS` 行；超出的只计数，flush 时补一条
 *    `decision_omitted`（避免大仓把表打爆）。
 */
import { createLog, type Phase } from "./log";
import type { Env } from "./types";

export interface RunEventInput {
  phase: Phase;
  /** `<phase>.start|end|error` | `decision` | `decision_omitted`。 */
  event: string;
  level?: "info" | "warn" | "error";
  reason?: string;
  image_path?: string;
  duration_ms?: number;
  /** 会被 JSON.stringify 并截断到 2KB。 */
  payload?: unknown;
}

export function createEventRecorder(
  env: Env,
  run: { run_id: string; repo: string },
): {
  /** 追加一条，内部缓冲。 */
  add(input: RunEventInput): void;
  /** 把缓冲写进 D1（分块 50 条/批），清空缓冲；永不抛。 */
  flush(): Promise<void>;
} {
  const log = createLog({ run_id: run.run_id, repo: run.repo });
  const buffer: EventRow[] = [];

  /** 已写入的 decision 行数（不含 decision_omitted）。 */
  let decisionRows = 0;
  /** 因封顶而未落行的 decision 数。 */
  let omittedDecisions = 0;

  const add = (input: RunEventInput): void => {
    if (input.event === "decision") {
      if (decisionRows >= MAX_DECISION_ROWS) {
        omittedDecisions += 1;
        return;
      }
      decisionRows += 1;
    }
    buffer.push(toRow(input));
  };

  const flush = async (): Promise<void> => {
    const pending = buffer.splice(0, buffer.length);
    if (omittedDecisions > 0) {
      pending.push(
        toRow({
          phase: "optimize",
          event: "decision_omitted",
          payload: { count: omittedDecisions },
        }),
      );
      omittedDecisions = 0;
    }
    if (pending.length === 0) return;

    try {
      for (let i = 0; i < pending.length; i += FLUSH_CHUNK) {
        const chunk = pending.slice(i, i + FLUSH_CHUNK);
        await env.DB.batch(
          chunk.map((row) => env.DB.prepare(INSERT_EVENT_SQL).bind(...row)),
        );
      }
    } catch (err) {
      // 日志写入不得影响 run：丢掉这一批，只留 warn。
      log.warn({ event: "events.persist_failed", err });
    }
  };

  function toRow(input: RunEventInput): EventRow {
    return [
      crypto.randomUUID(),
      run.run_id,
      new Date().toISOString(),
      input.phase,
      input.event,
      input.level ?? "info",
      input.reason ?? null,
      input.image_path ?? null,
      input.duration_ms ?? null,
      serializePayload(input.payload),
    ];
  }

  return { add, flush };
}

/** 图级 decision 每 run 的落行上限。 */
export const MAX_DECISION_ROWS = 500;

const FLUSH_CHUNK = 50;
const MAX_PAYLOAD_CHARS = 2048;

const INSERT_EVENT_SQL =
  "INSERT INTO run_events " +
  "(id, run_id, ts, phase, event, level, reason, image_path, duration_ms, payload) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

type EventRow = [
  string,
  string,
  string,
  string,
  string,
  string,
  string | null,
  string | null,
  number | null,
  string | null,
];

function serializePayload(payload: unknown): string | null {
  if (payload === undefined) return null;
  try {
    const json = JSON.stringify(payload);
    return typeof json === "string" ? json.slice(0, MAX_PAYLOAD_CHARS) : null;
  } catch {
    // 循环引用等：不因诊断字段打断写入。
    return null;
  }
}
