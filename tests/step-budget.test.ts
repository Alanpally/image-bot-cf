/**
 * §14.16 单步解码内存收口：`splitByDecodeBudget` + `estimateImageDecodeBytes`。
 *
 * 契约：
 *   1. 一步内累计**估算解码内存** ≤ 预算；超出的那张及其后所有条目进 leftovers；
 *   2. 顺序保持（head 是前缀），不重排、不丢条目；
 *   3. 拿不到文件头（null）按 0 计；单张就超预算时由调用方让它独占一步；
 *   4. 编排层把 leftovers 插回队列（`optimize-batch-{i}-r{k}`）继续跑。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  OPTIMIZE_STEP_DECODE_BUDGET,
  splitByDecodeBudget,
} from "../src/workflow/logic";
import { estimateImageDecodeBytes } from "../src/optimize/dispatch";
import { fixtureBytes } from "./wasm";

const entry = (path: string) => ({ path });

describe("splitByDecodeBudget（§14.16 步骤累计预算）", () => {
  it("累加不超预算 → 全部进 head、leftovers 为空", () => {
    const entries = [entry("a.png"), entry("b.png"), entry("c.png")];
    expect(splitByDecodeBudget(entries, [10, 20, 70], 100)).toEqual({
      head: entries,
      leftovers: [],
    });
  });

  it("第 3 张导致超额 → 前 2 张 head，第 3 张及其后全部 leftovers（不跳选）", () => {
    const entries = [
      entry("a.png"),
      entry("b.png"),
      entry("c.png"),
      entry("d.png"),
    ];
    expect(splitByDecodeBudget(entries, [10, 20, 80, 5], 100)).toEqual({
      head: [entries[0], entries[1]],
      leftovers: [entries[2], entries[3]],
    });
  });

  it("null 估算按满额计：未知那张独占一步，其后的都延后", () => {
    const entries = [entry("a.png"), entry("b.png"), entry("c.png")];
    expect(splitByDecodeBudget(entries, [10, null, 20], 30)).toEqual({
      head: [entries[0]],
      leftovers: [entries[1], entries[2]],
    });
  });

  it("开头就是 null → 只有它自己进 head", () => {
    const entries = [entry("unknown.bin"), entry("b.png")];
    expect(splitByDecodeBudget(entries, [null, 5], 30)).toEqual({
      head: [entries[0]],
      leftovers: [entries[1]],
    });
  });

  it("第一张即超预算 → head 为空、leftovers 为全部", () => {
    const entries = [entry("huge.png"), entry("b.png")];
    expect(splitByDecodeBudget(entries, [100, 5], 10)).toEqual({
      head: [],
      leftovers: entries,
    });
  });

  it("空输入得到两个空数组", () => {
    expect(splitByDecodeBudget([], [], 100)).toEqual({
      head: [],
      leftovers: [],
    });
  });

  it("estimates 长度与 entries 不一致 → RangeError", () => {
    expect(() => splitByDecodeBudget([entry("a.png")], [1, 2], 100)).toThrow(
      RangeError,
    );
  });

  it("默认预算是 96MB（与单图解码墙同量级）", () => {
    expect(OPTIMIZE_STEP_DECODE_BUDGET).toBe(96 * 1024 * 1024);
  });
});

describe("estimateImageDecodeBytes（§6.2 峰值模型复用）", () => {
  it("shot-small.png（1000×750 RGBA）→ 36 B/px", () => {
    const bytes = fixtureBytes("shot-small.png");
    expect(estimateImageDecodeBytes("shot-small.png", bytes)).toBe(
      36 * 1000 * 750,
    );
  });

  it("非图片路径 / 空字节 → null（调用方按 0 计）", () => {
    expect(estimateImageDecodeBytes("notes.txt", new Uint8Array([1, 2]))).toBe(
      null,
    );
    expect(estimateImageDecodeBytes("empty.png", new Uint8Array(0))).toBe(null);
    expect(estimateImageDecodeBytes("empty.gif", new Uint8Array(0))).toBe(null);
  });

  it("大小写不敏感（.PNG）", () => {
    const bytes = fixtureBytes("shot-small.png");
    expect(estimateImageDecodeBytes("SHOT.PNG", bytes)).toBe(36 * 1000 * 750);
  });
});

describe("optimize-run 接线（§14.16 步骤预算）", () => {
  const workflow = readFileSync("src/workflow/optimize-run.ts", "utf8");

  it("批次步骤按估算解码内存切 head/leftovers，并复用已下载的 blob", () => {
    expect(workflow).toContain("splitByDecodeBudget(");
    expect(workflow).toContain("estimateImageDecodeBytes(");
    expect(workflow).toContain("leftovers");
    expect(workflow).toMatch(/leftovers:\s*TreeBlob\[\]/);
  });

  it("leftovers 以确定性步骤名插回队列（`optimize-batch-{i}-r{k}`）", () => {
    expect(workflow).toContain("`optimize-batch-${index}-r${k}`");
  });
});
