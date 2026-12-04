/**
 * `collectMetrics` / `reportDailyMetrics` / `GET /ops/metrics`（DESIGN §15.5）。
 *
 * fake D1 按 SQL 形状复刻聚合口径：自然日补齐、状态分类、PR 开/合/关、
 * reason 直方图、phase nearest-rank 延迟、container/cache payload。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { collectMetrics, reportDailyMetrics } from "../src/metrics";
import { handleOps } from "../src/ops";
import type { Env } from "../src/types";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const TOKEN = "ops-secret";

type Row = Record<string, unknown>;

interface Seed {
  runs: Row[];
  runEvents: Row[];
  pulls: Row[];
}

function seed(): Seed {
  return {
    runs: [
      {
        run_id: "r1",
        state: "done",
        images_optimized: 2,
        bytes_before: 1000,
        bytes_after: 700,
        created_at: "2026-12-01T10:00:00.000Z",
      },
      {
        run_id: "r2",
        state: "failed",
        images_optimized: 0,
        bytes_before: 0,
        bytes_after: 0,
        created_at: "2026-12-01T11:00:00.000Z",
      },
      {
        run_id: "r3",
        state: "pr_open",
        images_optimized: 3,
        bytes_before: 2000,
        bytes_after: 1000,
        created_at: "2026-12-02T10:00:00.000Z",
      },
      {
        run_id: "r4",
        state: "skipped_schedule",
        images_optimized: 0,
        bytes_before: 0,
        bytes_after: 0,
        created_at: "2026-12-02T11:00:00.000Z",
      },
      {
        run_id: "r5",
        state: "aborted_by_human",
        images_optimized: 0,
        bytes_before: 0,
        bytes_after: 0,
        created_at: "2026-12-02T12:00:00.000Z",
      },
      {
        run_id: "r-old",
        state: "done",
        images_optimized: 99,
        bytes_before: 99,
        bytes_after: 1,
        created_at: "2026-11-01T10:00:00.000Z",
      },
    ],
    runEvents: [
      {
        run_id: "r1",
        ts: "2026-12-01T10:00:00.000Z",
        event: "decision",
        reason: "not_smaller",
      },
      {
        run_id: "r2",
        ts: "2026-12-01T11:00:00.000Z",
        event: "decision",
        reason: "not_smaller",
      },
      {
        run_id: "r3",
        ts: "2026-12-02T10:00:00.000Z",
        event: "decision",
        reason: "decode_failed",
      },
      {
        run_id: "r3",
        ts: "2026-12-02T10:00:01.000Z",
        event: "decision",
        reason: "container_channel",
        payload: JSON.stringify({
          tool: "sharp",
          runtime: "v26",
          input_bytes: 25_165_824,
          output_bytes: 8_388_608,
          rescued: true,
        }),
      },
      {
        run_id: "r3",
        ts: "2026-12-02T10:00:02.000Z",
        event: "decision",
        reason: "cache_hit",
        payload: JSON.stringify({
          count: 10,
          replayed: 4,
          own_artifact: 3,
          negative: 3,
        }),
      },
      {
        run_id: "r1",
        ts: "2026-12-01T10:00:00.000Z",
        event: "scan.end",
        phase: "scan",
        duration_ms: 100,
      },
      {
        run_id: "r1",
        ts: "2026-12-01T10:00:01.000Z",
        event: "scan.end",
        phase: "scan",
        duration_ms: 200,
      },
      {
        run_id: "r2",
        ts: "2026-12-01T11:00:00.000Z",
        event: "scan.end",
        phase: "scan",
        duration_ms: 300,
      },
      {
        run_id: "r3",
        ts: "2026-12-02T10:00:00.000Z",
        event: "scan.end",
        phase: "scan",
        duration_ms: 400,
      },
      {
        run_id: "r3",
        ts: "2026-12-02T10:00:01.000Z",
        event: "commit.end",
        phase: "commit",
        duration_ms: 50,
      },
      {
        run_id: "r3",
        ts: "2026-12-02T10:00:02.000Z",
        event: "commit.end",
        phase: "commit",
        duration_ms: 150,
      },
      {
        run_id: "r3",
        ts: "2026-12-02T10:00:03.000Z",
        event: "finish.start",
        phase: "finish",
        duration_ms: null,
      },
      {
        run_id: "r-old",
        ts: "2026-11-01T10:00:00.000Z",
        event: "decision",
        reason: "old_reason",
      },
    ],
    pulls: [
      {
        pr_number: 1,
        state: "merged",
        opened_at: "2026-12-01T12:00:00.000Z",
        closed_at: "2026-12-02T09:00:00.000Z",
      },
      {
        pr_number: 2,
        state: "closed",
        opened_at: "2026-12-02T08:00:00.000Z",
        closed_at: "2026-12-02T10:00:00.000Z",
      },
      {
        pr_number: 3,
        state: "open",
        opened_at: "2026-12-02T11:00:00.000Z",
        closed_at: null,
      },
      {
        pr_number: 4,
        state: "merged",
        opened_at: "2026-11-01T12:00:00.000Z",
        closed_at: "2026-11-02T12:00:00.000Z",
      },
    ],
  };
}

class FakeD1 {
  constructor(
    private readonly data: Seed,
    private readonly failAll = false,
  ) {}

  prepare(sql: string) {
    const norm = sql.replace(/\s+/g, " ").trim();
    const query = (args: unknown[]) => {
      if (this.failAll) throw new Error("boom");

      if (norm.startsWith("SELECT substr(created_at, 1, 10) AS day")) {
        return this.dailyRuns(String(args[0]));
      }
      if (norm.startsWith("SELECT substr(opened_at, 1, 10) AS day")) {
        return this.dailyOpened(String(args[0]));
      }
      if (norm.startsWith("SELECT substr(closed_at, 1, 10) AS day")) {
        return this.dailyClosed(String(args[0]));
      }
      if (norm.includes("COUNT(*) AS n FROM pulls WHERE state = 'open'")) {
        return [
          { n: this.data.pulls.filter((pull) => pull.state === "open").length },
        ];
      }
      if (norm.includes("FROM run_events e JOIN runs r")) {
        return this.reasonCounts(String(args[0]));
      }
      if (norm.startsWith("SELECT phase, duration_ms FROM run_events")) {
        return this.phaseDurations(String(args[0]));
      }
      if (norm.startsWith("SELECT reason, payload FROM run_events")) {
        return this.decisionPayloads(String(args[0]));
      }
      throw new Error(`unexpected SQL: ${norm}`);
    };

    return {
      bind: (...args: unknown[]) => ({
        all: async () => ({ results: query(args) }),
        first: async () => query(args)[0] ?? null,
      }),
      all: async () => ({ results: query([]) }),
      first: async () => query([])[0] ?? null,
    };
  }

  private dailyRuns(since: string): Row[] {
    const groups = new Map<string, Row>();
    for (const run of this.data.runs) {
      if (String(run.created_at) < since) continue;
      const day = String(run.created_at).slice(0, 10);
      const state = String(run.state);
      const completed = state === "done" || state === "pr_open";
      const failed = state === "failed";
      const skipped = state.startsWith("skipped_");
      const other = !completed && !failed && !skipped;
      const target = groups.get(day) ?? {
        day,
        runs: 0,
        completed: 0,
        failed: 0,
        skipped: 0,
        other: 0,
        images_optimized: 0,
        bytes_before: 0,
        bytes_after: 0,
      };
      target.runs = Number(target.runs) + 1;
      target.completed = Number(target.completed) + (completed ? 1 : 0);
      target.failed = Number(target.failed) + (failed ? 1 : 0);
      target.skipped = Number(target.skipped) + (skipped ? 1 : 0);
      target.other = Number(target.other) + (other ? 1 : 0);
      target.images_optimized =
        Number(target.images_optimized) + Number(run.images_optimized ?? 0);
      target.bytes_before =
        Number(target.bytes_before) + Number(run.bytes_before ?? 0);
      target.bytes_after =
        Number(target.bytes_after) + Number(run.bytes_after ?? 0);
      groups.set(day, target);
    }
    return [...groups.values()].sort((a, b) =>
      String(a.day).localeCompare(String(b.day)),
    );
  }

  private dailyOpened(since: string): Row[] {
    const groups = new Map<string, number>();
    for (const pull of this.data.pulls) {
      if (typeof pull.opened_at !== "string" || pull.opened_at < since)
        continue;
      const day = pull.opened_at.slice(0, 10);
      groups.set(day, (groups.get(day) ?? 0) + 1);
    }
    return [...groups.entries()].map(([day, opened]) => ({ day, opened }));
  }

  private dailyClosed(since: string): Row[] {
    const groups = new Map<string, Row>();
    for (const pull of this.data.pulls) {
      if (typeof pull.closed_at !== "string" || pull.closed_at < since)
        continue;
      const day = pull.closed_at.slice(0, 10);
      const target = groups.get(day) ?? { day, merged: 0, closed: 0 };
      if (pull.state === "merged") target.merged = Number(target.merged) + 1;
      if (pull.state === "closed") target.closed = Number(target.closed) + 1;
      groups.set(day, target);
    }
    return [...groups.values()].sort((a, b) =>
      String(a.day).localeCompare(String(b.day)),
    );
  }

  private reasonCounts(since: string): Row[] {
    const counts = new Map<string, number>();
    for (const event of this.data.runEvents) {
      if (
        event.event !== "decision" ||
        typeof event.reason !== "string" ||
        String(event.ts) < since
      ) {
        continue;
      }
      if (!this.data.runs.some((run) => run.run_id === event.run_id)) continue;
      counts.set(event.reason, (counts.get(event.reason) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  }

  private phaseDurations(since: string): Row[] {
    return this.data.runEvents.filter(
      (event) =>
        String(event.event).endsWith(".end") &&
        typeof event.duration_ms === "number" &&
        String(event.ts) >= since,
    );
  }

  private decisionPayloads(since: string): Row[] {
    return this.data.runEvents.filter(
      (event) =>
        event.event === "decision" &&
        (event.reason === "container_channel" ||
          event.reason === "cache_hit") &&
        String(event.ts) >= since,
    );
  }
}

function envWith(db: FakeD1): Env {
  return { DB: db, OPS_TOKEN: TOKEN } as unknown as Env;
}

function opsRequest(path: string): Request {
  return new Request(`https://imgbot.test${path}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("collectMetrics", () => {
  it("按自然日补齐并汇总 runs / PR / reason / phase / container / cache", async () => {
    const snapshot = await collectMetrics(envWith(new FakeD1(seed())), {
      days: 3,
      nowMs: NOW,
    });

    expect(snapshot.days).toBe(3);
    expect(snapshot.since).toBe("2026-12-01T00:00:00.000Z");
    expect(snapshot.daily).toHaveLength(3);
    expect(snapshot.daily.map((row) => row.day)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
    ]);

    expect(snapshot.totals).toEqual({
      runs: 5,
      completed: 2,
      failed: 1,
      skipped: 1,
      other: 1,
      imagesOptimized: 5,
      bytesBefore: 3000,
      bytesAfter: 1700,
      proposedSavedBytes: 1300,
      prsOpened: 3,
      prsMerged: 1,
      prsClosed: 1,
      openPulls: 1,
    });

    expect(snapshot.daily[0]).toMatchObject({
      day: "2026-12-01",
      runs: 2,
      completed: 1,
      failed: 1,
      imagesOptimized: 2,
      bytesBefore: 1000,
      bytesAfter: 700,
      prsOpened: 1,
    });
    expect(snapshot.daily[1]).toMatchObject({
      day: "2026-12-02",
      runs: 3,
      completed: 1,
      skipped: 1,
      other: 1,
      imagesOptimized: 3,
      prsOpened: 2,
      prsMerged: 1,
      prsClosed: 1,
    });
    expect(snapshot.daily[2]).toMatchObject({
      day: "2026-12-03",
      runs: 0,
    });

    const reasons = Object.fromEntries(
      snapshot.reasons.map((row) => [row.reason, row.count]),
    );
    expect(reasons).toEqual({
      not_smaller: 2,
      decode_failed: 1,
      container_channel: 1,
      cache_hit: 1,
    });

    expect(snapshot.phases).toEqual([
      { phase: "scan", count: 4, p50Ms: 200, p95Ms: 400, maxMs: 400 },
      { phase: "commit", count: 2, p50Ms: 50, p95Ms: 150, maxMs: 150 },
    ]);

    expect(snapshot.container).toEqual({
      runs: 1,
      rescued: 1,
      inputBytes: 25_165_824,
      outputBytes: 8_388_608,
    });
    expect(snapshot.cache).toEqual({
      events: 1,
      count: 10,
      replayed: 4,
      ownArtifact: 3,
      negative: 3,
    });
  });

  it("days 夹到 [1, 90]", async () => {
    const low = await collectMetrics(envWith(new FakeD1(seed())), {
      days: 0,
      nowMs: NOW,
    });
    expect(low.days).toBe(1);
    expect(low.daily).toHaveLength(1);

    const high = await collectMetrics(envWith(new FakeD1(seed())), {
      days: 500,
      nowMs: NOW,
    });
    expect(high.days).toBe(90);
    expect(high.daily).toHaveLength(90);
  });
});

describe("GET /ops/metrics", () => {
  it("默认 30 天；days 致命错误 → 400", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    const ok = await handleOps(
      opsRequest("/ops/metrics"),
      envWith(new FakeD1(seed())),
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      days: number;
      daily: Row[];
      totals: Row;
    };
    expect(body.days).toBe(30);
    expect(body.daily).toHaveLength(30);
    expect(body.totals.runs).toBe(5);

    const bad = await handleOps(
      opsRequest("/ops/metrics?days=abc"),
      envWith(new FakeD1(seed())),
    );
    expect(bad.status).toBe(400);
    await expect(bad.json()).resolves.toEqual({
      error: "bad_request",
      field: "days",
    });
  });
});

describe("reportDailyMetrics", () => {
  it("把昨天汇总成一条 metrics.daily", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});

    await reportDailyMetrics(envWith(new FakeD1(seed())), NOW);

    const record = info.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((row) => row.event === "metrics.daily");
    expect(record).toMatchObject({
      event: "metrics.daily",
      day: "2026-12-02",
      runs: 3,
      completed: 1,
      failed: 0,
      skipped: 1,
      other: 1,
      images_optimized: 3,
      prs_opened: 2,
      prs_merged: 1,
      prs_closed: 1,
      open_pulls: 1,
    });
    expect(record?.proposed_saved_bytes).toBe(1000);
  });

  it("聚合失败只发 warn，不抛出", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      reportDailyMetrics(envWith(new FakeD1(seed(), true)), NOW),
    ).resolves.toBeUndefined();

    const record = warn.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((row) => row.event === "metrics.daily_failed");
    expect(record?.level).toBe("warn");
  });
});
