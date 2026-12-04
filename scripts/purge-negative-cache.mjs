#!/usr/bin/env node
/**
 * 负缓存清理：删掉 `image_cache` 里 `result_hash IS NULL` 的行，让下一轮重新尝试优化。
 *
 * 为什么需要：`not_smaller` / `decode_failed` 会写负向缓存（§7.3）；codec 修好之后
 * 这些图不会自动重试，除非手工删行。这个脚本只碰负缓存，永远不删正向产物。
 *
 * 默认 dry-run；`--apply` 才写 D1。默认必须指定 `--repo`；全表清理要显式 `--all`。
 *
 *   node scripts/purge-negative-cache.mjs --repo AlanVane/org-notes
 *   node scripts/purge-negative-cache.mjs --repo AlanVane/org-notes --path images/logo.png
 *   node scripts/purge-negative-cache.mjs --repo AlanVane/org-notes --apply
 *   node scripts/purge-negative-cache.mjs --all --apply          # 全库负缓存
 *   node scripts/purge-negative-cache.mjs --local --repo o/r     # 本地 D1
 *
 * 清理前想清楚：下一轮会重新扫这些图；大仓可能因此开出一波 PR。若只是收尾，
 * 先把 `repos.enabled = 0`（见 AGENTS.md 的清理仪式）。
 */
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const DB = process.env.IMAGE_CACHE_DB ?? "image-bot-db";
const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const LOCAL = argv.includes("--local");
const ALL = argv.includes("--all");
const JSON_OUT = argv.includes("--json");

const repo = readFlag("--repo", "");
const path = readFlag("--path", "");
const sourceHash = readFlag("--source-hash", "");
const sample = readNumberFlag("--sample", 10);

if (!ALL && !repo) {
  fail("必须指定 --repo <owner/name>；确定要清全库负缓存时用 --all。");
}
if (ALL && (path || sourceHash)) {
  fail("--all 不能和 --path / --source-hash 一起用。");
}
if (sourceHash && !repo) {
  fail("--source-hash 需要同时指定 --repo。");
}

function readFlag(name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1 || index === argv.length - 1) return fallback;
  return argv[index + 1];
}

function readNumberFlag(name, fallback) {
  const raw = readFlag(name, null);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    fail(`${name} 需要 0..100 的整数`);
  }
  return value;
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

/** SQL 字符串字面量；repo/path/hash 都来自 D1 或用户参数，统一转义单引号。 */
function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function whereClause() {
  const clauses = ["result_hash IS NULL"];
  if (repo) clauses.push(`repo = ${sqlString(repo)}`);
  if (path) clauses.push(`path = ${sqlString(path)}`);
  if (sourceHash) clauses.push(`source_hash = ${sqlString(sourceHash)}`);
  return clauses.join(" AND ");
}

/** wrangler --json 偶尔在前面带 warning 文本：从第一个 '[' 开始截。 */
function parseWranglerJson(stdout) {
  const start = stdout.indexOf("[");
  if (start < 0) {
    throw new Error(`wrangler 输出不是 JSON：${stdout.slice(0, 200)}`);
  }
  return JSON.parse(stdout.slice(start));
}

async function wrangler(args) {
  const { stdout } = await run("npx", ["wrangler", ...args], {
    cwd: PROJECT,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  });
  return stdout;
}

async function query(sql) {
  const scope = LOCAL ? "--local" : "--remote";
  const stdout = await wrangler([
    "d1",
    "execute",
    DB,
    scope,
    "--json",
    "--command",
    sql,
  ]);
  return parseWranglerJson(stdout).flatMap((batch) => batch.results ?? []);
}

async function main() {
  const where = whereClause();
  const counts = await query(
    "SELECT repo, COUNT(*) AS n FROM image_cache " +
      `WHERE ${where} GROUP BY repo ORDER BY repo`,
  );
  const total = counts.reduce((sum, row) => sum + Number(row.n ?? 0), 0);

  if (total === 0) {
    console.log("没有匹配的负缓存行。");
    return;
  }

  const sampleRows = await query(
    "SELECT repo, path, source_hash, source_size FROM image_cache " +
      `WHERE ${where} ORDER BY repo, path LIMIT ${sample}`,
  );

  if (JSON_OUT) {
    console.log(
      JSON.stringify(
        {
          scope: LOCAL ? "local" : "remote",
          database: DB,
          filters: { repo: repo || null, path: path || null, sourceHash: sourceHash || null, all: ALL },
          total,
          byRepo: counts.map((row) => ({ repo: row.repo, count: Number(row.n) })),
          sample: sampleRows,
          applied: APPLY,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`scope: ${LOCAL ? "local" : "remote"} ${DB}`);
    console.log(`negative rows: ${total}`);
    for (const row of counts) console.log(`  ${row.repo}: ${row.n}`);
    console.log(`\nsample (${sampleRows.length}/${sample || 0}):`);
    for (const row of sampleRows) {
      console.log(`  ${row.repo} ${row.path} ${row.source_hash} ${row.source_size}B`);
    }
  }

  if (!APPLY) {
    if (!JSON_OUT) {
      console.log("\ndry-run：加 --apply 才会删除这些负缓存行。");
      console.log("提醒：下一轮会重新尝试优化；大仓可能开出一波 PR。");
    }
    return;
  }

  const scope = LOCAL ? "--local" : "--remote";
  await wrangler([
    "d1",
    "execute",
    DB,
    scope,
    "--json",
    "--command",
    `DELETE FROM image_cache WHERE ${where}`,
  ]);

  // `wrangler d1 execute --command` 对 DML 不一定回 meta.changes（实测只给 duration），
  // 所以用删除前的 total 与删除后的剩余数对账，别把成功删掉误报成 0。
  const remaining = await query(
    "SELECT COUNT(*) AS n FROM image_cache " + `WHERE ${where}`,
  );
  const remainingTotal = Number(remaining[0]?.n ?? 0);
  const deleted = Math.max(0, total - remainingTotal);

  if (JSON_OUT) {
    console.log(
      JSON.stringify(
        { applied: true, deleted, remaining: remainingTotal },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `\napplied: deleted ${deleted} negative cache row(s); remaining ${remainingTotal}.`,
    );
  }
}

main().catch((error) => {
  console.error(`error: ${error?.message ?? error}`);
  process.exit(1);
});
