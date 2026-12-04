/**
 * 卡死 run 自愈（§15.6）：running > 2h → failed + stale_lock_reaped + DO finish。
 *
 * fake D1 复刻两条 SQL；fake REPO_LOCK 只记录 getByName/finish 调用。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { STALE_RUN_REAP_MS, reapStaleRuns } from "../src/maintenance";
import type { Env } from "../src/types";

const NOW = Date.parse("2026-12-04T00:00:00Z");
const HOUR = 60 * 60 * 1000;
const CUTOFF = new Date(NOW - STALE_RUN_REAP_MS).toISOString();

interface StaleRow {
  run_id: string;
  installation_id: number;
  repo: string;
  created_at: string;
  state?: string;
}

interface FakeOptions {
  updateChanges?: number;
  failOn?: "select" | "update";
  finishThrows?: boolean;
}

class FakeD1 {
  readonly updates: Array<{ sql: string; args: unknown[] }> = [];
  readonly finishCalls: string[] = [];

  constructor(
    private readonly rows: StaleRow[],
    private readonly options: FakeOptions = {},
  ) {}

  prepare(sql: string) {
    const norm = sql.replace(/\s+/g, " ").trim();

    if (
      norm.startsWith(
        "SELECT run_id, installation_id, repo, created_at FROM runs",
      )
    ) {
      if (this.options.failOn === "select") throw new Error("select boom");
      return {
        bind: (...args: unknown[]) => ({
          all: async () => ({
            results: this.rows
              .filter(
                (row) =>
                  row.state === "running" &&
                  row.created_at < String(args[0]),
              )
              .slice(0, Number(args[1])),
          }),
        }),
      };
    }

    if (
      norm.startsWith(
        "UPDATE runs SET state = 'failed', error = 'stale_lock_reaped'",
      )
    ) {
      if (this.options.failOn === "update") throw new Error("update boom");
      return {
        bind: (...args: unknown[]) => ({
          run: async () => {
            this.updates.push({ sql: norm, args });
            return { meta: { changes: this.options.updateChanges ?? 1 } };
          },
        }),
      };
    }

    throw new Error(`unexpected SQL: ${norm}`);
  }
}

function envWith(db: FakeD1, options: FakeOptions = {}): Env {
  return {
    DB: db,
    REPO_LOCK: {
      getByName: (name: string) => ({
        finish: async (runId: string) => {
          if (options.finishThrows) throw new Error("finish boom");
          db.finishCalls.push(`${name}:${runId}`);
          return { startedRunId: null };
        },
      }),
    },
  } as unknown as Env;
}

function seed(): StaleRow[] {
  return [
    {
      run_id: "run-old",
      installation_id: 42,
      repo: "acme/site",
      created_at: new Date(NOW - 3 * HOUR).toISOString(),
      state: "running",
    },
    {
      run_id: "run-fresh",
      installation_id: 42,
      repo: "acme/site",
      created_at: new Date(NOW - 1 * HOUR).toISOString(),
      state: "running",
    },
    {
      run_id: "run-done",
      installation_id: 42,
      repo: "acme/site",
      created_at: new Date(NOW - 4 * HOUR).toISOString(),
      state: "done",
    },
  ];
}

function records(spy: {
  mock: { calls: unknown[][] };
}): Array<Record<string, unknown>> {
  return spy.mock.calls.map((call) => call[0] as Record<string, unknown>);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reapStaleRuns", () => {
  it("只收 2h 前的 running，写 failed 并释放对应 RepoLock", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = new FakeD1(seed());

    await reapStaleRuns(envWith(db), NOW);

    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].args).toEqual([
      new Date(NOW).toISOString(),
      "run-old",
      CUTOFF,
    ]);
    expect(db.finishCalls).toEqual(["repo:42/acme/site:run-old"]);

    const record = records(warn).find(
      (row) => row.event === "health.stale_run_reaped",
    );
    expect(record).toMatchObject({
      event: "health.stale_run_reaped",
      run_id: "run-old",
      repo: "acme/site",
      age_min: 180,
      released: true,
      level: "warn",
    });
  });

  it("DO finish 失败仍保留 D1 收尾，并记一条 warn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = new FakeD1(seed());

    await reapStaleRuns(envWith(db, { finishThrows: true }), NOW);

    expect(db.updates).toHaveLength(1);
    expect(db.finishCalls).toEqual([]);

    const events = records(warn).map((row) => row.event);
    expect(events).toContain("health.stale_reap_finish_failed");
    const reaped = records(warn).find(
      (row) => row.event === "health.stale_run_reaped",
    );
    expect(reaped?.released).toBe(false);
  });

  it("UPDATE 没改到行（并发收尾）→ 不调 finish、不发 reaped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = new FakeD1(seed(), { updateChanges: 0 });

    await reapStaleRuns(envWith(db), NOW);

    expect(db.updates).toHaveLength(1);
    expect(db.finishCalls).toEqual([]);
    expect(
      records(warn).some((row) => row.event === "health.stale_run_reaped"),
    ).toBe(false);
  });

  it("查询失败只发 warn，不抛出", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      reapStaleRuns(
        envWith(new FakeD1(seed(), { failOn: "select" })),
        NOW,
      ),
    ).resolves.toBeUndefined();

    const record = records(warn).find(
      (row) => row.event === "health.stale_reap_failed",
    );
    expect(record?.level).toBe("warn");
  });
});
