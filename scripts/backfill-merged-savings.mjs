#!/usr/bin/env node
/**
 * D27 历史回填：给已 merged 的 `pulls` 行补 `bytes_before / bytes_after / images`。
 *
 * 数据来源是 PR 的 head commit 消息（`pulls.head_sha`）里的 `*Total -- Xkb -> Ykb`
 * 行；单图 PR 没有 Total 行，退化为解析唯一一张图。commit message 是逐字契约，
 * 比自定义 `prBody` 更可靠。
 *
 * 默认 dry-run；`--apply` 才写远程 D1。需要 `gh` 已登录且有这些仓库的读权限。
 *
 *   node scripts/backfill-merged-savings.mjs
 *   node scripts/backfill-merged-savings.mjs --repo AlanVane/org-notes --apply
 */
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const DB = process.env.MERGED_SAVINGS_DB ?? "image-bot-db";
const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const JSON_OUT = argv.includes("--json");
const repoFilter = readFlag("--repo", "");
const limit = readNumberFlag("--limit", 0);

function readFlag(name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1 || index === argv.length - 1) return fallback;
  return argv[index + 1];
}

function readNumberFlag(name, fallback) {
  const raw = readFlag(name, null);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) fail(`${name} 需要非负整数`);
  return value;
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function parseWranglerJson(stdout) {
  const start = stdout.indexOf("[");
  if (start < 0) {
    throw new Error(`wrangler 输出不是 JSON：${stdout.slice(0, 200)}`);
  }
  return JSON.parse(stdout.slice(start));
}

async function wrangler(args) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const { stdout } = await run("npx", ["wrangler", ...args], {
        cwd: PROJECT,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      });
      return stdout;
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
      }
    }
  }
  throw lastError;
}

async function gh(args) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { stdout } = await run("gh", args, {
        cwd: PROJECT,
        maxBuffer: 4 * 1024 * 1024,
        timeout: 120_000,
      });
      return stdout.trim();
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  throw lastError;
}

async function loadRows() {
  const sql =
    "SELECT installation_id, repo, pr_number, head_sha FROM pulls " +
    "WHERE state = 'merged' AND bytes_before IS NULL " +
    (repoFilter ? `AND repo = ${sqlString(repoFilter)} ` : "") +
    "ORDER BY repo, pr_number";
  const stdout = await wrangler([
    "d1",
    "execute",
    DB,
    "--remote",
    "--json",
    "--command",
    sql,
  ]);
  const rows = parseWranglerJson(stdout).flatMap((batch) => batch.results ?? []);
  return limit > 0 ? rows.slice(0, limit) : rows;
}

/**
 * 从 commit message 解析 PR 总字节与图片数。
 * 多图：`*Total -- 1,234.56kb -> 987.65kb (20%)`
 * 单图：只有 `*path -- ...` 一行。
 */
function parseCommitMessageStats(message) {
  const lines = String(message ?? "").split(/\r?\n/);
  const statLines = lines
    .map((line) => line.trim())
    .filter((line) => /^\*?.+ -- [\d,]+\.\d+kb -> [\d,]+\.\d+kb \(\d+(?:\.\d+)?%\)$/.test(line));
  if (statLines.length === 0) return null;

  const total = statLines.find((line) => line.startsWith("*Total --"));
  const source = total ?? statLines[0];
  const match = /^\*?.+ -- ([\d,]+\.\d+)kb -> ([\d,]+\.\d+)kb \(\d+(?:\.\d+)?%\)$/.exec(source);
  if (!match) return null;

  const beforeKb = Number(match[1].replaceAll(",", ""));
  const afterKb = Number(match[2].replaceAll(",", ""));
  if (!Number.isFinite(beforeKb) || !Number.isFinite(afterKb)) return null;

  return {
    beforeBytes: Math.round(beforeKb * 1024),
    afterBytes: Math.round(afterKb * 1024),
    images: statLines.filter((line) => !line.startsWith("*Total --")).length,
    totalLine: Boolean(total),
  };
}

async function main() {
  const rows = await loadRows();
  if (rows.length === 0) {
    console.log("没有需要回填的 merged pulls 行（bytes_before IS NULL）。");
    return;
  }

  const results = [];
  let errors = 0;
  for (const row of rows) {
    if (!row.head_sha) {
      results.push({ ...row, skipped: "no_head_sha" });
      continue;
    }
    try {
      const message = await gh([
        "api",
        `repos/${row.repo}/commits/${row.head_sha}`,
        "--jq",
        ".commit.message",
      ]);
      const parsed = parseCommitMessageStats(message);
      if (!parsed) {
        results.push({ ...row, skipped: "no_stats" });
      } else {
        results.push({ ...row, ...parsed, skipped: null });
      }
    } catch (error) {
      errors += 1;
      results.push({
        ...row,
        skipped: "gh_failed",
        error: String(error?.message ?? error).slice(0, 160),
      });
    }
  }

  const filled = results.filter((row) => !row.skipped);
  const skipped = results.length - filled.length;

  if (JSON_OUT) {
    console.log(
      JSON.stringify(
        {
          checked: results.length,
          filled: filled.length,
          skipped,
          errors,
          applied: APPLY,
          rows: results,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`checked: ${results.length}`);
    console.log(`parsed: ${filled.length}`);
    console.log(`skipped: ${skipped}`);
    console.log(`errors: ${errors}`);
    for (const row of results.slice(0, 20)) {
      console.log(
        row.skipped
          ? `  skip ${row.repo}#${row.pr_number}: ${row.skipped}`
          : `  ${row.repo}#${row.pr_number}: ` +
              `${row.beforeBytes}B -> ${row.afterBytes}B (${row.images} files)`,
      );
    }
  }

  if (!APPLY) {
    if (!JSON_OUT) console.log("\ndry-run：加 --apply 才写远程 D1。");
    return;
  }

  const updates = filled.map(
    (row) =>
      "UPDATE pulls SET bytes_before = " +
      `${row.beforeBytes}, bytes_after = ${row.afterBytes}, images = ${row.images} ` +
      `WHERE installation_id = ${row.installation_id} AND repo = ${sqlString(row.repo)} ` +
      `AND pr_number = ${row.pr_number} AND state = 'merged' AND bytes_before IS NULL;`,
  );

  // 一次性提交，避免 18 次 wrangler 调用被网络抖动打断。
  await wrangler([
    "d1",
    "execute",
    DB,
    "--remote",
    "--json",
    "--command",
    updates.join("\n"),
  ]);

  const remaining = await wrangler([
    "d1",
    "execute",
    DB,
    "--remote",
    "--json",
    "--command",
    "SELECT COUNT(*) AS n FROM pulls WHERE state = 'merged' AND bytes_before IS NULL",
  ]);
  const remainingCount = Number(
    parseWranglerJson(remaining).flatMap((batch) => batch.results ?? [])[0]?.n ??
      0,
  );

  if (JSON_OUT) {
    console.log(
      JSON.stringify(
        { applied: true, updated: filled.length, remaining: remainingCount },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `\napplied: updated ${filled.length} pulls row(s); remaining ${remainingCount}.`,
    );
  }
}

main().catch((error) => {
  console.error(`error: ${error?.message ?? error}`);
  process.exit(1);
});
