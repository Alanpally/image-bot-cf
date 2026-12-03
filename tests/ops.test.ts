/**
 * `/ops` 只读端点（DESIGN.md §15.5）测试。
 *
 * 用记录 SQL/绑定参数的 fake D1 断言语义：鉴权一律 404、run 时间线升序、
 * 事件截断、stuck 的 30 分钟边界、health 汇总。不引入新依赖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleOps } from "../src/ops";
import type { Env } from "../src/types";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TOKEN = "ops-secret-token";

type Row = Record<string, unknown>;

interface Seed {
  runs?: Row[];
  runEvents?: Row[];
  pulls?: Row[];
  deadLetters?: Row[];
}

class FakeD1 {
  readonly runs: Row[];
  readonly runEvents: Row[];
  readonly pulls: Row[];
  readonly deadLetters: Row[];
  private readonly failOn?: string;

  constructor(seed: Seed = {}, options: { failOn?: string } = {}) {
    this.runs = [...(seed.runs ?? [])];
    this.runEvents = [...(seed.runEvents ?? [])];
    this.pulls = [...(seed.pulls ?? [])];
    this.deadLetters = [...(seed.deadLetters ?? [])];
    this.failOn = options.failOn;
  }

  prepare(sql: string) {
    const db = this;
    const statement = (args: unknown[]) => ({
      async first<T>(): Promise<T | null> {
        const rows = db.query(sql, args);
        return (rows[0] ?? null) as T | null;
      },
      async all<T>(): Promise<{ results: T[] }> {
        return { results: db.query(sql, args) as unknown as T[] };
      },
    });
    // 真实 D1 的 prepare 直接可 first/all；bind 只是预设参数。
    return { ...statement([]), bind: (...args: unknown[]) => statement(args) };
  }

  query(sql: string, args: unknown[]): Row[] {
    const norm = sql.replace(/\s+/g, " ").trim();
    if (this.failOn && norm.includes(this.failOn)) {
      throw new Error(`no such table: ${this.failOn}`);
    }
    const limit = Number(/LIMIT (\d+)/i.exec(norm)?.[1] ?? "100");

    if (norm.startsWith("SELECT * FROM runs WHERE run_id")) {
      return this.runs.filter((row) => row.run_id === args[0]);
    }

    if (norm.startsWith("SELECT * FROM run_events WHERE run_id")) {
      return this.runEvents
        .filter((row) => row.run_id === args[0])
        .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
        .slice(0, limit);
    }

    if (norm.startsWith("SELECT * FROM pulls WHERE installation_id")) {
      const [installation, repo, prNumber, openedAt] = args;
      return this.pulls
        .filter(
          (row) =>
            row.installation_id === installation &&
            row.repo === repo &&
            (Number(row.pr_number) === Number(prNumber) ||
              (row.opened_at != null &&
                String(row.opened_at) >= String(openedAt))),
        )
        .sort((a, b) => Number(b.pr_number) - Number(a.pr_number))
        .slice(0, limit);
    }

    if (
      norm.startsWith(
        "SELECT run_id, repo, created_at FROM runs WHERE state = 'running'",
      )
    ) {
      const before = String(args[0]);
      return this.runs
        .filter(
          (row) => row.state === "running" && String(row.created_at) < before,
        )
        .sort((a, b) =>
          String(a.created_at).localeCompare(String(b.created_at)),
        )
        .slice(0, limit);
    }

    if (
      norm.startsWith(
        "SELECT COUNT(*) AS count, MIN(received_at) AS oldest FROM dead_letters",
      )
    ) {
      const oldest = this.deadLetters
        .map((row) => String(row.received_at))
        .sort()[0];
      return [{ count: this.deadLetters.length, oldest: oldest ?? null }];
    }

    if (
      norm.startsWith(
        "SELECT run_id, state, created_at FROM runs ORDER BY created_at DESC",
      )
    ) {
      return this.runs
        .slice()
        .sort((a, b) =>
          String(b.created_at).localeCompare(String(a.created_at)),
        )
        .slice(0, limit);
    }

    /* ------------------------------------------------------------------ */
    /* /ops/recent / /ops/repo / /ops/pr                                  */
    /* ------------------------------------------------------------------ */

    if (
      norm.startsWith(
        "SELECT run_id, installation_id, repo, trigger, state, pr_number",
      ) &&
      norm.includes("FROM runs") &&
      norm.includes("ORDER BY created_at DESC")
    ) {
      const state = norm.includes("WHERE state = ?1") ? String(args[0]) : null;
      return this.runs
        .filter((row) => state === null || row.state === state)
        .slice()
        .sort((a, b) =>
          String(b.created_at).localeCompare(String(a.created_at)),
        )
        .slice(0, limit);
    }

    if (
      norm.startsWith(
        "SELECT COUNT(*) AS run_count, COALESCE(SUM(images_optimized)",
      )
    ) {
      const repo = String(args[0]);
      const rows = this.runs.filter((row) => row.repo === repo);
      return [
        {
          run_count: rows.length,
          images_optimized: rows.reduce(
            (sum, row) => sum + Number(row.images_optimized ?? 0),
            0,
          ),
          bytes_before: rows.reduce(
            (sum, row) => sum + Number(row.bytes_before ?? 0),
            0,
          ),
          bytes_after: rows.reduce(
            (sum, row) => sum + Number(row.bytes_after ?? 0),
            0,
          ),
          last_run_at:
            rows
              .map((row) => String(row.created_at))
              .sort()
              .at(-1) ?? null,
        },
      ];
    }

    if (norm.startsWith("SELECT run_id, trigger, state, pr_number")) {
      const repo = String(args[0]);
      const prNumber = norm.includes("pr_number = ?2") ? Number(args[1]) : null;
      return this.runs
        .filter(
          (row) =>
            row.repo === repo &&
            (prNumber === null || Number(row.pr_number) === prNumber),
        )
        .slice()
        .sort((a, b) =>
          String(b.created_at).localeCompare(String(a.created_at)),
        )
        .slice(0, limit);
    }

    if (norm.includes("FROM run_events e JOIN runs r")) {
      const repo = String(args[0]);
      const since = String(args[1]);
      const counts = new Map<string, number>();
      for (const event of this.runEvents) {
        if (
          event.event !== "decision" ||
          event.reason == null ||
          String(event.ts) < since
        ) {
          continue;
        }
        const run = this.runs.find((row) => row.run_id === event.run_id);
        if (!run || run.repo !== repo) continue;
        const reason = String(event.reason);
        counts.set(reason, (counts.get(reason) ?? 0) + 1);
      }
      return [...counts.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
    }

    if (
      norm.startsWith(
        "SELECT state, COUNT(*) AS count FROM pulls WHERE repo = ?1",
      )
    ) {
      const repo = String(args[0]);
      const counts = new Map<string, number>();
      for (const pull of this.pulls) {
        if (pull.repo !== repo) continue;
        const state = String(pull.state ?? "");
        counts.set(state, (counts.get(state) ?? 0) + 1);
      }
      return [...counts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([state, count]) => ({ state, count }));
    }

    if (
      norm.startsWith(
        "SELECT pr_number, branch, state, opened_at, closed_at FROM pulls",
      )
    ) {
      const repo = String(args[0]);
      return this.pulls
        .filter((pull) => pull.repo === repo)
        .slice()
        .sort((a, b) =>
          String(b.opened_at ?? "").localeCompare(String(a.opened_at ?? "")),
        )
        .slice(0, limit);
    }

    if (norm.startsWith("SELECT * FROM pulls WHERE repo = ?1 AND pr_number")) {
      return this.pulls.filter(
        (pull) =>
          pull.repo === args[0] && Number(pull.pr_number) === Number(args[1]),
      );
    }

    throw new Error(`unexpected SQL: ${norm}`);
  }
}

function envWith(db: FakeD1, token: string | undefined = TOKEN): Env {
  return { DB: db, OPS_TOKEN: token } as unknown as Env;
}

function opsRequest(path: string, token: string | null = TOKEN): Request {
  const headers = new Headers();
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  return new Request(`https://imgbot.test${path}`, { headers });
}

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* -------------------------------------------------------------------------- */
/* 鉴权                                                                        */
/* -------------------------------------------------------------------------- */

describe("handleOps 鉴权", () => {
  it("缺 Authorization → 404（JSON + no-store）", async () => {
    const res = await handleOps(
      opsRequest("/ops/health", null),
      envWith(new FakeD1()),
    );

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual({ error: "not_found" });
  });

  it("token 错误 → 404", async () => {
    const res = await handleOps(
      opsRequest("/ops/health", "wrong-token"),
      envWith(new FakeD1()),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "not_found" });
  });

  it("OPS_TOKEN 未配置 → 一律 404（带了任何 token 也一样）", async () => {
    const res = await handleOps(
      opsRequest("/ops/run/r1", "anything"),
      envWith(new FakeD1(), undefined),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "not_found" });
  });

  it("错 token 与未知路径同为 404 not_found（不可探测）", async () => {
    const wrong = await handleOps(
      opsRequest("/ops/health", "wrong-token"),
      envWith(new FakeD1()),
    );
    const unknown = await handleOps(
      opsRequest("/ops/nope", TOKEN),
      envWith(new FakeD1()),
    );

    expect(unknown.status).toBe(wrong.status);
    await expect(unknown.json()).resolves.toEqual(await wrong.json());
  });
});

/* -------------------------------------------------------------------------- */
/* /ops/run/:id                                                                */
/* -------------------------------------------------------------------------- */

describe("/ops/run/:id", () => {
  const seed = (): Seed => ({
    runs: [
      {
        run_id: "run-1",
        installation_id: 42,
        repo: "acme/site",
        state: "done",
        error: null,
        pr_number: 9,
        created_at: iso(-2 * HOUR),
      },
    ],
    runEvents: [
      { id: "e2", run_id: "run-1", ts: iso(-90 * MINUTE), event: "scan.end" },
      { id: "e1", run_id: "run-1", ts: iso(-2 * HOUR), event: "scan.start" },
      { id: "e3", run_id: "run-1", ts: iso(-60 * MINUTE), event: "finish.end" },
    ],
    pulls: [
      {
        installation_id: 42,
        repo: "acme/site",
        pr_number: 5,
        state: "closed",
        opened_at: iso(-3 * HOUR),
      },
      {
        installation_id: 42,
        repo: "acme/site",
        pr_number: 9,
        state: "open",
        opened_at: iso(-1 * HOUR),
      },
      {
        installation_id: 42,
        repo: "acme/other",
        pr_number: 99,
        state: "open",
        opened_at: iso(-1 * HOUR),
      },
    ],
  });

  it("返回 run + events（ts 升序）+ 只回本条 run 的 pull", async () => {
    const res = await handleOps(
      opsRequest("/ops/run/run-1"),
      envWith(new FakeD1(seed())),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as {
      run: Row;
      events: Row[];
      pulls: Row[];
      truncated: boolean;
    };
    expect(body.run.run_id).toBe("run-1");
    expect(body.run.error).toBeNull();
    expect(body.events.map((event) => event.id)).toEqual(["e1", "e2", "e3"]);
    // 5 是 run 之前开的旧 PR（且不是本 run 的 pr_number），99 属别的仓：都不该出现。
    expect(body.pulls.map((pull) => pull.pr_number)).toEqual([9]);
    expect(body.truncated).toBe(false);
  });

  it("未知 id → 404", async () => {
    const res = await handleOps(
      opsRequest("/ops/run/missing"),
      envWith(new FakeD1(seed())),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "not_found" });
  });

  it("events 超过 500 行：只回最后 500 条（升序）并标 truncated", async () => {
    const events: Row[] = [];
    for (let i = 0; i < 620; i += 1) {
      events.push({
        id: `e${i}`,
        run_id: "run-1",
        // 字典序 = 时间序。
        ts: iso(-620 * MINUTE + i * MINUTE),
      });
    }

    const db = new FakeD1({
      runs: [{ run_id: "run-1", installation_id: 1, repo: "o/r" }],
      runEvents: events,
    });
    const res = await handleOps(opsRequest("/ops/run/run-1"), envWith(db));

    const body = (await res.json()) as {
      events: Row[];
      truncated: boolean;
    };
    expect(body.truncated).toBe(true);
    expect(body.events).toHaveLength(500);
    // 最后 500 条 = 序号 120..619，升序后首尾即这两条。
    expect(body.events[0].id).toBe("e120");
    expect(body.events[499].id).toBe("e619");
  });

  it("查询失败 → 500 query_failed 并记日志", async () => {
    const db = new FakeD1(seed(), {
      failOn: "SELECT * FROM runs WHERE run_id",
    });
    const res = await handleOps(opsRequest("/ops/run/run-1"), envWith(db));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: "query_failed" });
    expect(console.error).toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* /ops/health                                                                 */
/* -------------------------------------------------------------------------- */

describe("/ops/health", () => {
  it("stuck 只认 running 且 created_at 严格早于 30 分钟前", async () => {
    const db = new FakeD1({
      runs: [
        // 31 分钟前：命中。
        {
          run_id: "stuck-old",
          repo: "o/r1",
          state: "running",
          created_at: iso(-31 * MINUTE),
        },
        // 恰好 30 分钟前：不命中（严格小于）。
        {
          run_id: "stuck-boundary",
          repo: "o/r2",
          state: "running",
          created_at: iso(-30 * MINUTE),
        },
        // 29 分钟前：不命中。
        {
          run_id: "running-new",
          repo: "o/r3",
          state: "running",
          created_at: iso(-29 * MINUTE),
        },
        // 更早但已收尾：不命中。
        {
          run_id: "done-old",
          repo: "o/r4",
          state: "done",
          created_at: iso(-3 * HOUR),
        },
        // 最近一行（lastRun）。
        {
          run_id: "last-done",
          repo: "o/r5",
          state: "done",
          created_at: iso(-5 * MINUTE),
        },
      ],
      deadLetters: [
        { received_at: iso(-2 * HOUR) },
        { received_at: iso(-4 * HOUR) },
      ],
    });

    const res = await handleOps(opsRequest("/ops/health"), envWith(db));
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      stuck: Array<{ run_id: string }>;
      dlq: { count: number; oldest: string | null };
      lastRun: { run_id: string; state: string; age_ms: number };
      generatedAt: string;
    };

    expect(body.stuck.map((row) => row.run_id)).toEqual(["stuck-old"]);
    expect(body.dlq).toEqual({ count: 2, oldest: iso(-4 * HOUR) });
    expect(body.lastRun).toEqual({
      run_id: "last-done",
      state: "done",
      created_at: iso(-5 * MINUTE),
      age_ms: 5 * MINUTE,
    });
    expect(body.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it("空库：stuck/dlq/lastRun 都用空值表达", async () => {
    const res = await handleOps(
      opsRequest("/ops/health"),
      envWith(new FakeD1()),
    );

    const body = (await res.json()) as {
      stuck: unknown[];
      dlq: { count: number; oldest: string | null };
      lastRun: unknown;
    };
    expect(body.stuck).toEqual([]);
    expect(body.dlq).toEqual({ count: 0, oldest: null });
    expect(body.lastRun).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* /ops/recent                                                                 */
/* -------------------------------------------------------------------------- */

describe("/ops/recent", () => {
  const seed = (): Seed => ({
    runs: [
      {
        run_id: "run-old",
        installation_id: 42,
        repo: "acme/site",
        trigger: "push",
        state: "failed",
        pr_number: null,
        images_total: 3,
        images_optimized: 1,
        bytes_before: 100,
        bytes_after: 80,
        error: "boom",
        created_at: iso(-3 * HOUR),
      },
      {
        run_id: "run-new",
        installation_id: 42,
        repo: "acme/site",
        trigger: "schedule",
        state: "done",
        pr_number: 9,
        images_total: 2,
        images_optimized: 2,
        bytes_before: 500,
        bytes_after: 300,
        error: null,
        created_at: iso(-1 * HOUR),
      },
      {
        run_id: "run-mid",
        installation_id: 7,
        repo: "other/repo",
        trigger: "push",
        state: "failed",
        pr_number: null,
        images_total: 1,
        images_optimized: 0,
        bytes_before: 0,
        bytes_after: 0,
        error: "decode_failed",
        created_at: iso(-2 * HOUR),
      },
    ],
  });

  it("默认按 created_at 倒序", async () => {
    const res = await handleOps(
      opsRequest("/ops/recent"),
      envWith(new FakeD1(seed())),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      runs: Row[];
      limit: number;
      state: string | null;
    };
    expect(body.limit).toBe(50);
    expect(body.state).toBeNull();
    expect(body.runs.map((run) => run.run_id)).toEqual([
      "run-new",
      "run-mid",
      "run-old",
    ]);
  });

  it("state 精确过滤 + limit 生效", async () => {
    const res = await handleOps(
      opsRequest("/ops/recent?state=failed&limit=1"),
      envWith(new FakeD1(seed())),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Row[]; limit: number };
    expect(body.limit).toBe(1);
    // failed 里最新的是 run-mid。
    expect(body.runs.map((run) => run.run_id)).toEqual(["run-mid"]);
  });

  it("limit 非数字 → 400 bad_request", async () => {
    const res = await handleOps(
      opsRequest("/ops/recent?limit=abc"),
      envWith(new FakeD1(seed())),
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: "bad_request",
      field: "limit",
    });
  });
});

/* -------------------------------------------------------------------------- */
/* /ops/repo/:owner/:repo                                                      */
/* -------------------------------------------------------------------------- */

describe("/ops/repo/:owner/:repo", () => {
  const seed = (): Seed => ({
    runs: [
      {
        run_id: "run-1",
        installation_id: 42,
        repo: "acme/site",
        state: "done",
        images_optimized: 2,
        bytes_before: 1000,
        bytes_after: 700,
        created_at: iso(-2 * HOUR),
      },
      {
        run_id: "run-2",
        installation_id: 42,
        repo: "acme/site",
        state: "failed",
        images_optimized: 0,
        bytes_before: 0,
        bytes_after: 0,
        created_at: iso(-1 * HOUR),
      },
      {
        run_id: "run-other",
        installation_id: 42,
        repo: "acme/other",
        state: "done",
        images_optimized: 99,
        bytes_before: 9999,
        bytes_after: 1,
        created_at: iso(-30 * MINUTE),
      },
    ],
    runEvents: [
      {
        id: "e1",
        run_id: "run-1",
        ts: iso(-2 * HOUR),
        event: "decision",
        reason: "not_smaller",
      },
      {
        id: "e2",
        run_id: "run-1",
        ts: iso(-2 * HOUR + 1),
        event: "decision",
        reason: "not_smaller",
      },
      {
        id: "e3",
        run_id: "run-2",
        ts: iso(-1 * HOUR),
        event: "decision",
        reason: "decode_failed",
      },
      {
        id: "e4",
        run_id: "run-1",
        ts: iso(-2 * HOUR),
        event: "scan.end",
      },
      {
        id: "e5",
        run_id: "run-other",
        ts: iso(-30 * MINUTE),
        event: "decision",
        reason: "too_large",
      },
      {
        id: "e6",
        run_id: "run-1",
        ts: iso(-100 * DAY),
        event: "decision",
        reason: "old_reason",
      },
    ],
    pulls: [
      {
        installation_id: 42,
        repo: "acme/site",
        pr_number: 9,
        branch: "imgbot",
        state: "merged",
        opened_at: iso(-3 * HOUR),
        closed_at: iso(-2 * HOUR),
      },
      {
        installation_id: 42,
        repo: "acme/site",
        pr_number: 8,
        branch: "imgbot-2",
        state: "closed",
        opened_at: iso(-4 * HOUR),
        closed_at: iso(-3 * HOUR),
      },
      {
        installation_id: 42,
        repo: "acme/site",
        pr_number: 7,
        branch: "imgbot",
        state: "open",
        opened_at: iso(-5 * HOUR),
        closed_at: null,
      },
      {
        installation_id: 42,
        repo: "acme/other",
        pr_number: 99,
        branch: "imgbot",
        state: "open",
        opened_at: iso(-1 * HOUR),
        closed_at: null,
      },
    ],
  });

  it("返回仓库 totals、最近 runs、PR 分布与 30 天 reason 直方图", async () => {
    const res = await handleOps(
      opsRequest("/ops/repo/acme/site"),
      envWith(new FakeD1(seed())),
    );
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      repo: string;
      found: boolean;
      totals: Row;
      runs: Row[];
      pulls: Row[];
      pullCounts: Row[];
      reasons: Row[];
      windowDays: number;
    };
    expect(body.repo).toBe("acme/site");
    expect(body.found).toBe(true);
    expect(body.totals).toEqual({
      runs: 2,
      imagesOptimized: 2,
      bytesBefore: 1000,
      bytesAfter: 700,
      proposedSavedBytes: 300,
      lastRunAt: iso(-1 * HOUR),
    });
    expect(body.runs.map((run) => run.run_id)).toEqual(["run-2", "run-1"]);
    expect(body.pulls.map((pull) => pull.pr_number)).toEqual([9, 8, 7]);
    expect(body.pullCounts).toEqual([
      { state: "closed", count: 1 },
      { state: "merged", count: 1 },
      { state: "open", count: 1 },
    ]);
    // 30 天窗口外的 old_reason 与别的仓的 too_large 都不出现。
    expect(body.reasons).toEqual([
      { reason: "not_smaller", count: 2 },
      { reason: "decode_failed", count: 1 },
    ]);
    expect(body.windowDays).toBe(30);
  });

  it("days 夹到 90 天；未知仓库返回 found:false 与空集合", async () => {
    const wide = await handleOps(
      opsRequest("/ops/repo/acme/site?days=365"),
      envWith(new FakeD1(seed())),
    );
    const wideBody = (await wide.json()) as {
      windowDays: number;
      reasons: Row[];
    };
    expect(wideBody.windowDays).toBe(90);
    // 100 天前的 old_reason 仍落在 90 天窗口外。
    expect(wideBody.reasons.map((row) => row.reason)).not.toContain(
      "old_reason",
    );

    const missing = await handleOps(
      opsRequest("/ops/repo/acme/missing"),
      envWith(new FakeD1(seed())),
    );
    expect(missing.status).toBe(200);
    const missingBody = (await missing.json()) as {
      found: boolean;
      totals: Row;
      runs: Row[];
      pulls: Row[];
    };
    expect(missingBody.found).toBe(false);
    expect(missingBody.totals).toMatchObject({ runs: 0 });
    expect(missingBody.runs).toEqual([]);
    expect(missingBody.pulls).toEqual([]);
  });

  it("路径段数不对 → 404；days 非数字 → 400", async () => {
    const short = await handleOps(
      opsRequest("/ops/repo/acme"),
      envWith(new FakeD1(seed())),
    );
    expect(short.status).toBe(404);

    const extra = await handleOps(
      opsRequest("/ops/repo/acme/site/extra"),
      envWith(new FakeD1(seed())),
    );
    expect(extra.status).toBe(404);

    const badDays = await handleOps(
      opsRequest("/ops/repo/acme/site?days=abc"),
      envWith(new FakeD1(seed())),
    );
    expect(badDays.status).toBe(400);
    await expect(badDays.json()).resolves.toEqual({
      error: "bad_request",
      field: "days",
    });
  });
});

/* -------------------------------------------------------------------------- */
/* /ops/pr/:owner/:repo/:number                                                */
/* -------------------------------------------------------------------------- */

describe("/ops/pr/:owner/:repo/:number", () => {
  const seed = (): Seed => ({
    runs: [
      {
        run_id: "run-pr-9-old",
        repo: "acme/site",
        pr_number: 9,
        state: "pr_open",
        created_at: iso(-3 * HOUR),
      },
      {
        run_id: "run-pr-9-new",
        repo: "acme/site",
        pr_number: 9,
        state: "pr_open",
        created_at: iso(-2 * HOUR),
      },
      {
        run_id: "run-pr-8",
        repo: "acme/site",
        pr_number: 8,
        state: "pr_open",
        created_at: iso(-1 * HOUR),
      },
      {
        run_id: "run-other",
        repo: "acme/other",
        pr_number: 9,
        state: "pr_open",
        created_at: iso(-30 * MINUTE),
      },
    ],
    pulls: [
      {
        installation_id: 42,
        repo: "acme/site",
        pr_number: 9,
        branch: "imgbot",
        state: "merged",
        opened_at: iso(-3 * HOUR),
        closed_at: iso(-2 * HOUR),
      },
    ],
  });

  it("返回 pull 与所有相关 runs（倒序）", async () => {
    const res = await handleOps(
      opsRequest("/ops/pr/acme/site/9"),
      envWith(new FakeD1(seed())),
    );
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      repo: string;
      pr_number: number;
      pull: Row;
      runs: Row[];
    };
    expect(body.repo).toBe("acme/site");
    expect(body.pr_number).toBe(9);
    expect(body.pull).toMatchObject({ pr_number: 9, state: "merged" });
    expect(body.runs.map((run) => run.run_id)).toEqual([
      "run-pr-9-new",
      "run-pr-9-old",
    ]);
  });

  it("未知 PR → 404；非法编号 → 404", async () => {
    const missing = await handleOps(
      opsRequest("/ops/pr/acme/site/123"),
      envWith(new FakeD1(seed())),
    );
    expect(missing.status).toBe(404);

    for (const number of ["0", "abc", "-1"]) {
      const res = await handleOps(
        opsRequest(`/ops/pr/acme/site/${number}`),
        envWith(new FakeD1(seed())),
      );
      expect(res.status).toBe(404);
    }
  });
});
