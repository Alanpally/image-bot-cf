/**
 * `src/events.ts`：run_events 写入器（§7.1 / §15.3）。
 *
 * fake D1 只记录 `batch()` 里的语句参数：断言封顶、分块、payload 截断与失败降级，
 * 不依赖 workerd。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_DECISION_ROWS, createEventRecorder } from "../src/events";
import type { Env } from "../src/types";

interface Statement {
  sql: string;
  args: unknown[];
}

class FakeD1 {
  /** 每个 batch 的语句参数（按调用顺序）。 */
  batches: unknown[][][] = [];

  constructor(private readonly options: { fail?: boolean } = {}) {}

  prepare(sql: string) {
    return {
      bind(...args: unknown[]): Statement {
        return { sql, args };
      },
    };
  }

  async batch(stmts: Statement[]) {
    if (this.options.fail) throw new Error("batch failed");
    this.batches.push(stmts.map((stmt) => stmt.args));
    return stmts.map(() => ({ success: true, meta: { changes: 1 } }));
  }

  /** 所有已写入的行（列序同 INSERT）。 */
  rows(): unknown[][] {
    return this.batches.flat();
  }

  batchSizes(): number[] {
    return this.batches.map((batch) => batch.length);
  }
}

function envWith(db: FakeD1): Env {
  return { DB: db } as unknown as Env;
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createEventRecorder", () => {
  it("decision 封顶 500 行，超出部分补一条 decision_omitted", async () => {
    const db = new FakeD1();
    const events = createEventRecorder(envWith(db), {
      run_id: "run-1",
      repo: "o/r",
    });

    for (let i = 0; i < MAX_DECISION_ROWS + 10; i += 1) {
      events.add({
        phase: "optimize",
        event: "decision",
        image_path: `img-${i}.png`,
        reason: "not_smaller",
      });
    }
    await events.flush();

    const rows = db.rows();
    const decisions = rows.filter((row) => row[4] === "decision");
    const omitted = rows.filter((row) => row[4] === "decision_omitted");

    expect(decisions).toHaveLength(MAX_DECISION_ROWS);
    expect(omitted).toHaveLength(1);
    expect(omitted[0][1]).toBe("run-1");
    expect(omitted[0][5]).toBe("info");
    expect(JSON.parse(omitted[0][9] as string)).toEqual({ count: 10 });

    // 501 行按 50 条/批：10 个满批 + 1 个单行批。
    expect(db.batchSizes().every((size) => size <= 50)).toBe(true);
    expect(db.batchSizes().reduce((sum, size) => sum + size, 0)).toBe(501);
  });

  it("batch 抛错时 flush 不抛，只打 events.persist_failed warn", async () => {
    const db = new FakeD1({ fail: true });
    const events = createEventRecorder(envWith(db), {
      run_id: "run-2",
      repo: "o/r",
    });
    events.add({ phase: "scan", event: "scan.start" });

    await expect(events.flush()).resolves.toBeUndefined();

    expect(db.batches).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
    const record = vi.mocked(console.warn).mock.calls[0][0] as {
      event: string;
      run_id: string;
      err: { message: string };
    };
    expect(record.event).toBe("events.persist_failed");
    expect(record.run_id).toBe("run-2");
    expect(record.err.message).toBe("batch failed");
  });

  it("payload 序列化后截断到 2KB", async () => {
    const db = new FakeD1();
    const events = createEventRecorder(envWith(db), {
      run_id: "run-3",
      repo: "o/r",
    });
    const big = "x".repeat(3000);
    events.add({
      phase: "scan",
      event: "scan.end",
      duration_ms: 12,
      payload: { blob: big },
    });

    await events.flush();

    const row = db.rows()[0];
    expect(row[1]).toBe("run-3");
    expect(row[3]).toBe("scan");
    expect(row[4]).toBe("scan.end");
    expect(row[5]).toBe("info");
    expect(row[8]).toBe(12);
    expect((row[9] as string).length).toBe(2048);
    expect(row[9]).toBe(JSON.stringify({ blob: big }).slice(0, 2048));
  });
});
