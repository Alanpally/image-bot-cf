/**
 * Issue API 边界测试（DESIGN.md §2.2 D21）。
 *
 * 覆盖三件事：找回 issue 时必须跳过 PR（issues 列表里两者混在一起）、
 * 分页兜底、以及 create/update 的请求形状。
 */
import { describe, expect, it } from "vitest";

import { GitDataClient, type FetchLike } from "../src/github/gitdata";

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function capturing(
  handler: (url: string, body?: Record<string, unknown>) => Response,
): {
  impl: FetchLike;
  calls: Array<{ url: string; method: string; body?: Record<string, unknown> }>;
} {
  const calls: Array<{
    url: string;
    method: string;
    body?: Record<string, unknown>;
  }> = [];
  const impl: FetchLike = async (input, init) => {
    const url = String(input);
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined;
    calls.push({ url, method: init?.method ?? "GET", body });
    return handler(url, body);
  };
  return { impl, calls };
}

const TITLE = "ImageBot report: images that could not be optimized";

describe("findIssueByTitle", () => {
  it("跳过 PR（issues 列表里同标题 PR 也出现）并返回 issue 编号/状态", async () => {
    const { impl, calls } = capturing(() =>
      jsonRes([
        { number: 3, title: TITLE, state: "open", pull_request: {} },
        { number: 4, title: TITLE, state: "closed" },
      ]),
    );
    const client = new GitDataClient({ token: "t", fetchImpl: impl });
    await expect(client.findIssueByTitle("o", "r", TITLE)).resolves.toEqual({
      number: 4,
      state: "closed",
    });
    expect(calls[0].url).toContain("/repos/o/r/issues?");
    expect(calls[0].url).toContain("state=all");
  });

  it("首页没命中且满 100 条 → 翻下一页", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `noise-${i}`,
      state: "open",
    }));
    const { impl, calls } = capturing((url) =>
      url.includes("page=2")
        ? jsonRes([{ number: 999, title: TITLE, state: "open" }])
        : jsonRes(full),
    );
    const client = new GitDataClient({ token: "t", fetchImpl: impl });
    await expect(client.findIssueByTitle("o", "r", TITLE)).resolves.toEqual({
      number: 999,
      state: "open",
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toContain("page=2");
  });

  it("找不到 → null", async () => {
    const { impl } = capturing(() => jsonRes([]));
    const client = new GitDataClient({ token: "t", fetchImpl: impl });
    await expect(client.findIssueByTitle("o", "r", TITLE)).resolves.toBeNull();
  });
});

describe("createIssue / updateIssue", () => {
  it("createIssue 取回 number", async () => {
    const { impl, calls } = capturing(() =>
      jsonRes({ number: 42, title: TITLE }, 201),
    );
    const client = new GitDataClient({ token: "t", fetchImpl: impl });
    await expect(
      client.createIssue("o", "r", { title: TITLE, body: "b" }),
    ).resolves.toEqual({ number: 42 });
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toContain("/repos/o/r/issues");
    expect(calls[0].body).toEqual({ title: TITLE, body: "b" });
  });

  it("updateIssue 只 PATCH 传入的字段（正文 + 重开）", async () => {
    const { impl, calls } = capturing(() => jsonRes({ number: 7 }));
    const client = new GitDataClient({ token: "t", fetchImpl: impl });
    await client.updateIssue("o", "r", 7, { body: "b", state: "open" });
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].url).toContain("/repos/o/r/issues/7");
    expect(calls[0].body).toEqual({ body: "b", state: "open" });
  });
});
