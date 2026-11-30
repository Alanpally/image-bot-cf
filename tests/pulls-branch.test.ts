/**
 * D11：`pulls` 记下分片分支名，仪表盘能看出某行 PR 属于哪一片。
 *
 * 行为主体（切片、提交、PR 打开）已由既有测试覆盖；这里锁「这一列真的
 * 从写入到渲染贯通」的四段接线，避免以后只改一半：
 *   1. D1 schema 有 `branch` 列（+ 老库 ALTER 说明）；
 *   2. `PULL_UPSERT` 写入分片分支（单 PR 路径固定 `imgbot`）；
 *   3. `/stats` 查询与响应投影 `branch`；
 *   4. 前端只在有值时渲染分支标签（旧行为 NULL 不显示）。
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

describe("D11 pulls.branch 接线", () => {
  const schema = read("db/schema.sql");
  const workflow = read("src/workflow/optimize-run.ts");
  const api = read("src/dashboard/api.ts");
  const app = read("public/app.js");

  it("schema：pulls 有 branch 列，并记录老库迁移语句", () => {
    expect(schema).toMatch(/CREATE TABLE pulls \([\s\S]*?branch\s+TEXT/);
    expect(schema).toContain("ALTER TABLE pulls ADD COLUMN branch TEXT;");
  });

  it("workflow：upsert 写 branch，多片绑 shard.branch，单片绑 imgbot", () => {
    expect(workflow).toContain(
      "INSERT INTO pulls (installation_id, repo, pr_number, branch, head_sha",
    );
    expect(workflow).toContain("branch = excluded.branch");
    expect(workflow).toMatch(/prNumber,\s*\n\s*shard\.branch,/);
    expect(workflow).toMatch(/prNumber,\s*\n\s*"imgbot",/);
  });

  it("api：/stats 查询并投影 branch", () => {
    expect(api).toContain(
      "SELECT pr_number, branch, state, opened_at, closed_at FROM pulls",
    );
    expect(api).toMatch(/branch:\s*row\.branch \?\? null/);
  });

  it("app：仅在 branch 有值时渲染标签", () => {
    expect(app).toContain(
      'if (pull.branch) summary.append(node("span", "pull-branch", pull.branch));',
    );
  });
});
