#!/usr/bin/env node
/**
 * Marketplace listing 文案对账（`docs/marketplace-listing.md` ↔ 线上 listing）。
 *
 * 背景：listing 的三段文案（short / full / extended）**只能**在 GitHub 后台人工编辑，
 * GraphQL 是只读的。于是"文档里写的"和"线上生效的"会静默漂移——2026-11-30 就发生过一次：
 * `fullDescription` 还留着旧版的 "compresses every PNG, JPEG, GIF and SVG it finds"。
 * 之前这条对账是手工跑一段 `gh api graphql` 再肉眼比，正是会漏的形态。
 *
 * 用法：
 *   node scripts/verify-listing.mjs            # 逐段比对，退出码即结论
 *   node scripts/verify-listing.mjs --dump     # 打印线上原文（排查用）
 *
 * 退出码：0 = 三段逐字一致；1 = 有漂移 / 查询失败。
 * 需要 `gh` 已登录（用当前 gh 用户的 token；listing 查询对 App 所属账户可见）。
 *
 * 只读：不调用任何修改接口，也不会把查询结果写回仓库。
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOC = resolve(PROJECT, "docs/marketplace-listing.md");
const SLUG = process.env.LISTING_SLUG ?? "image-bot-cf";

/** 文档里的标题 → GraphQL 字段。 */
const SECTIONS = [
  ["Short description", "shortDescription"],
  ["Full description", "fullDescription"],
  ["Extended description", "extendedDescription"],
];

const QUERY = `query($slug:String!){ marketplaceListing(slug:$slug){ isDraft isPublic shortDescription fullDescription extendedDescription } }`;

/** 取 Markdown 里某标题之后第一个 ```text 代码块（文档的正本格式）。 */
function docBlock(markdown, heading) {
  const at = markdown.indexOf(`## ${heading}`);
  if (at < 0) throw new Error(`文档缺少标题「## ${heading}」`);
  const open = markdown.indexOf("```text", at);
  if (open < 0) throw new Error(`「${heading}」下没有 \`\`\`text 代码块`);
  const start = open + "```text".length;
  const close = markdown.indexOf("```", start);
  if (close < 0) throw new Error(`「${heading}」的代码块未闭合`);
  // 代码块内容以换行开头、以换行结尾；两端各去掉一个（与线上字符串对齐）。
  return markdown.slice(start, close).replace(/^\n/, "").replace(/\n$/, "");
}

async function fetchListing() {
  const { stdout } = await run(
    "gh",
    ["api", "graphql", "-f", `query=${QUERY}`, "-f", `slug=${SLUG}`],
    { cwd: PROJECT, maxBuffer: 4 * 1024 * 1024, timeout: 60_000 },
  );
  const parsed = JSON.parse(stdout);
  if (parsed.errors?.length) {
    throw new Error(`GraphQL 报错：${JSON.stringify(parsed.errors[0])}`);
  }
  const listing = parsed?.data?.marketplaceListing;
  if (!listing) throw new Error(`listing "${SLUG}" 不存在或当前 token 不可见`);
  return listing;
}

const DUMP = process.argv.includes("--dump");

let listing;
try {
  listing = await fetchListing();
} catch (error) {
  console.error(`✗ 读取线上 listing 失败：${error.message}`);
  process.exit(1);
}

if (DUMP) {
  console.log(`slug=${SLUG} isDraft=${listing.isDraft} isPublic=${listing.isPublic}`);
  for (const [, field] of SECTIONS) {
    console.log(`\n## ${field}\n${listing[field] ?? "(null)"}`);
  }
  process.exit(0);
}

const markdown = readFileSync(DOC, "utf8");
const drift = [];

for (const [heading, field] of SECTIONS) {
  const doc = docBlock(markdown, heading);
  const live = typeof listing[field] === "string" ? listing[field] : "";
  if (doc === live) {
    console.log(`✓ ${field} 与文档逐字一致（${live.length} 字符）`);
    continue;
  }

  console.error(`✗ ${field} 与文档不一致`);
  const a = doc.split("\n");
  const b = live.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] === b[i]) continue;
    console.error(`  首个差异在第 ${i + 1} 行`);
    console.error(`    文档: ${JSON.stringify(a[i] ?? "(缺失)")}`);
    console.error(`    线上: ${JSON.stringify(b[i] ?? "(缺失)")}`);
    break;
  }
  drift.push(field);
}

// draft/public 也报一下：审核中与已公开的"当前生效"含义不同。
console.log(
  `listing 状态：isDraft=${listing.isDraft} isPublic=${listing.isPublic}` +
    (listing.isPublic ? "" : "（未公开 = 审核中或未发布）"),
);

if (drift.length > 0) {
  console.error(
    `\n✗ ${drift.length} 段漂移（${drift.join(" / ")}）：线上改动仍需在 GitHub 后台人工编辑，` +
      "然后把新文案写回 docs/marketplace-listing.md",
  );
  process.exit(1);
}
console.log("\n✓ 三段文案与线上 listing 一致");
