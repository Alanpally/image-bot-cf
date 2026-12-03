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
