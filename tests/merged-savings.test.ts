/**
 * D27 merged savings 的四段接线：
 *   schema 列 → PULL_UPSERT 写每片统计 → /stats 聚合 merged → 前端 Merged 卡片。
 *
 * 行为聚合在 `tests/api.test.ts` 用 fake D1 覆盖；这里锁"别只改一半"。
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

describe("D27 merged savings 接线", () => {
  const schema = read("db/schema.sql");
  const workflow = read("src/workflow/optimize-run.ts");
  const api = read("src/dashboard/api.ts");
  const app = read("public/app.js");

  it("schema：pulls 有统计列与老库 ALTER", () => {
    expect(schema).toMatch(
      /CREATE TABLE pulls \([\s\S]*?bytes_before\s+INTEGER/,
    );
    expect(schema).toContain(
      "ALTER TABLE pulls ADD COLUMN bytes_before INTEGER;",
    );
    expect(schema).toContain(
      "ALTER TABLE pulls ADD COLUMN bytes_after INTEGER;",
    );
    expect(schema).toContain("ALTER TABLE pulls ADD COLUMN images INTEGER;");
  });

  it("workflow：upsert 写每片统计，冲突时覆盖", () => {
    expect(workflow).toContain(
      "INSERT INTO pulls (installation_id, repo, pr_number, branch, head_sha, state, opened_at, ",
    );
    expect(workflow).toContain("bytes_before = excluded.bytes_before");
    expect(workflow).toContain("bytes_after = excluded.bytes_after");
    expect(workflow).toContain("images = excluded.images");
    expect(workflow.match(/prSizes\.beforeBytes/g)?.length).toBe(2);
    expect(workflow.match(/prFiles\.length/g)?.length).toBe(2);
  });

  it("api：/stats 聚合 merged 的字节与 PR 数", () => {
    expect(api).toContain("AS merged_pulls");
    expect(api).toContain("AS closed_pulls");
    expect(api).toContain("AS merged_saved_bytes");
    expect(api).toContain("mergedSavedKb:");
    expect(api).toContain("mergedPulls:");
    expect(api).toContain("pullAcceptancePct:");
  });

  it("app：渲染 Merged 卡片", () => {
    expect(app).toContain('"Merged"');
    expect(app).toContain("mergedSavedKb");
    expect(app).toContain("mergedPulls");
    expect(app).toContain("accepted");
  });
});
