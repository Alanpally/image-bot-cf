/**
 * §15.6 业务自检：只在条件非零时发事件，且自身失败不抛。
 *
 * fake D1 只实现 `prepare().bind().first()`，断言的是**判定口径**
 * （30 分钟窗口、只在 >0 时发）与降级行为。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PR_BURST_THRESHOLD,
  PR_BURST_WINDOW_MS,
  STUCK_RUN_MS,
  reportHealth,
} from "../src/maintenance";
import type { Env } from "../src/types";

const NOW = Date.parse("2026-12-03T08:00:00Z");

interface Seed {
  stuck: number;
  dlq: { n: number; oldest: string | null };
  /** 1 小时内新开的 PR 数；缺省 0。 */
  prs?: number;
  failOn?: "stuck" | "dlq" | "prs";
}

class FakeD1 {
  readonly seen: Array<{ sql: string; args: unknown[] }> = [];

  constructor(private readonly seed: Seed) {}

  prepare(sql: string) {
    const self = this;
    const norm = sql.replace(/\s+/g, " ").trim();

    const first = async (args: unknown[]) => {
      self.seen.push({ sql: norm, args });
      const kind = norm.includes("dead_letters")
        ? "dlq"
        : norm.includes("state = 'running'")
          ? "stuck"
          : norm.includes("FROM pulls WHERE opened_at")
            ? "prs"
            : null;
      if (self.seed.failOn && self.seed.failOn === kind) {
        throw new Error("boom");
      }
      if (kind === "stuck") return { n: self.seed.stuck };
      if (kind === "dlq") return self.seed.dlq;
      if (kind === "prs") return { n: self.seed.prs ?? 0 };
      return null;
    };

    return {
      bind(...args: unknown[]) {
        return { first: () => first(args) };
      },
      first: () => first([]),
    };
  }
}

function envWith(db: FakeD1): Env {
  return { DB: db } as unknown as Env;
}

function records(spy: {
  mock: { calls: unknown[][] };
}): Array<Record<string, unknown>> {
  return spy.mock.calls.map((call) => call[0] as Record<string, unknown>);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reportHealth", () => {
  it("卡死、积压、PR 都未到阈值时，一条日志都不发", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await reportHealth(
      envWith(
        new FakeD1({
          stuck: 0,
          dlq: { n: 0, oldest: null },
          prs: PR_BURST_THRESHOLD - 1,
        }),
      ),
      NOW,
    );

    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("有卡死 run 时发 health.stuck_run，窗口是 now - 30 分钟", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = new FakeD1({ stuck: 2, dlq: { n: 0, oldest: null } });

    await reportHealth(envWith(db), NOW);

    const stuckQuery = db.seen.find((entry) =>
      entry.sql.includes("state = 'running'"),
    );
    expect(stuckQuery?.args).toEqual([
      new Date(NOW - STUCK_RUN_MS).toISOString(),
    ]);

    const [record] = records(error);
    expect(record.event).toBe("health.stuck_run");
    expect(record.count).toBe(2);
    expect(record.level).toBe("error");
  });

  it("有 DLQ 积压时发 health.dlq_backlog，带最早一条的时间", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await reportHealth(
      envWith(
        new FakeD1({
          stuck: 0,
          dlq: { n: 3, oldest: "2026-12-02T00:00:00.000Z" },
        }),
      ),
      NOW,
    );

    const [record] = records(error);
    expect(record.event).toBe("health.dlq_backlog");
    expect(record.count).toBe(3);
    expect(record.oldest).toBe("2026-12-02T00:00:00.000Z");
  });

  it("1 小时内新开 PR 达到片数硬顶时发 health.pr_burst", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = new FakeD1({
      stuck: 0,
      dlq: { n: 0, oldest: null },
      prs: PR_BURST_THRESHOLD,
    });

    await reportHealth(envWith(db), NOW);

    const query = db.seen.find((entry) =>
      entry.sql.includes("FROM pulls WHERE opened_at"),
    );
    expect(query?.args).toEqual([
      new Date(NOW - PR_BURST_WINDOW_MS).toISOString(),
    ]);

    const [record] = records(warn);
    expect(record.event).toBe("health.pr_burst");
    expect(record.count).toBe(PR_BURST_THRESHOLD);
    expect(record.threshold).toBe(PR_BURST_THRESHOLD);
    expect(record.level).toBe("warn");
  });

  it("自检自身报错时退成一条 warn，不抛出", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      reportHealth(
        envWith(
          new FakeD1({
            stuck: 0,
            dlq: { n: 0, oldest: null },
            failOn: "stuck",
          }),
        ),
        NOW,
      ),
    ).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
    const [record] = records(warn);
    expect(record.event).toBe("health.check_failed");
  });
});
