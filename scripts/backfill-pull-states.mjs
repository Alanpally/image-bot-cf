#!/usr/bin/env node
/**
 * D23 历史回填：把 `pulls` 里已有的 `closed` 行按 GitHub 的 `merged_at` 升级成 `merged`。
 *
 * 为什么需要：30 分钟巡检从 2026-12-03 起才会对新发生的 merge/close 回写；在此之前
 * 线上 370 行全是 `closed`，其中相当一部分其实已经合并。不跑一次回填，仪表盘的
 * “Merged” 永远只能看到新数据。
 *
 * 默认 dry-run：只读 D1 与 GitHub，打印每个仓库的 merged/closed 统计；加 `--apply`
 * 才写远程 D1。幂等：只处理 `state != 'merged'` 的行，重复跑不会多写。
 *
 *   node scripts/backfill-pull-states.mjs                 # dry-run，全量
 *   node scripts/backfill-pull-states.mjs --limit 20      # dry-run，先抽样
 *   node scripts/backfill-pull-states.mjs --repo AlanVane/pictures
 *   node scripts/backfill-pull-states.mjs --apply         # 写远程 D1
 *
 * 凭据来源：仓库根 `.dev.vars`（不提交），`GITHUB_APP_ID` / `GITHUB_PRIVATE_KEY`
 * 可被同名环境变量覆盖。只打印仓库名、PR 号与计数，从不打印 token/私钥。
 */
import { execFile } from "node:child_process";
import { createSign } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const API = "https://api.github.com";
const DB = process.env.PULL_STATES_DB ?? "image-bot-db";
const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_VARS = resolve(PROJECT, ".dev.vars");
const run = promisify(execFile);

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const LOCAL = argv.includes("--local");
const LIMIT = readFlag("--limit", 0);
const REPO_FILTER = readFlag("--repo", "");

function readFlag(name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1 || index === argv.length - 1) return fallback;
  const raw = argv[index + 1];
  if (name === "--limit") {
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
      fail("--limit 需要非负整数");
    }
    return value;
  }
  return raw;
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

/** 解析 `KEY=VALUE` 行；支持多行 PEM 与 `\n` 转义（与 scripts/installations.mjs 同口径）。 */
function parseDevVars(text) {
  const lines = text.split(/\r?\n/);
  const vars = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;

    let value = line.slice(eq + 1).trim();
    const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : null;

    if (quote) {
      if (value.length >= 2 && value.endsWith(quote)) {
        value = value.slice(1, -1);
      } else {
        const parts = [value.slice(1)];
        while (++i < lines.length) {
          const next = lines[i].trim();
          if (next.endsWith(quote)) {
            parts.push(next.slice(0, -1));
            break;
          }
          parts.push(next);
        }
        value = parts.join("\n");
      }
    } else if (value.startsWith("-----BEGIN") && !value.includes("-----END")) {
      const parts = [value];
      while (++i < lines.length) {
        const next = lines[i].trim();
        parts.push(next);
        if (next.includes("-----END")) break;
      }
      value = parts.join("\n");
    }

    vars[key] = value;
  }

  return vars;
}

function loadCredentials() {
  let fileVars = {};
  try {
    fileVars = parseDevVars(readFileSync(DEV_VARS, "utf8"));
  } catch {
    // 允许纯环境变量模式
  }

  const appId = process.env.GITHUB_APP_ID || fileVars.GITHUB_APP_ID;
  let privateKey =
    process.env.GITHUB_PRIVATE_KEY || fileVars.GITHUB_PRIVATE_KEY;

  if (!appId || !privateKey) {
    fail(
      "缺少 GITHUB_APP_ID 或 GITHUB_PRIVATE_KEY：请在仓库根 `.dev.vars` 填写，" +
        "或用同名环境变量提供。",
    );
  }
  if (privateKey.includes("\\n")) privateKey = privateKey.replace(/\\n/g, "\n");
  return { appId, privateKey };
}

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

/** RS256 App JWT（PKCS#1 与 PKCS#8 都由 node:crypto 直接接受）。 */
function createAppJwt(appId, privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }),
  );
  const signingInput = `${header}.${payload}`;

  let signature;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signature = signer.sign(privateKey);
  } catch {
    fail(
      "GITHUB_PRIVATE_KEY 无法用于 RS256 签名：应为 PEM（`BEGIN RSA PRIVATE KEY` " +
        "或 `BEGIN PRIVATE KEY`），`.dev.vars` 中换行需写成 `\\n`。",
    );
  }

  return `${signingInput}.${signature.toString("base64url")}`;
}

/** wrangler --json 偶尔在前面带 warning 文本：从第一个 '[' 开始截。 */
function parseWranglerJson(stdout) {
  const start = stdout.indexOf("[");
  if (start < 0) throw new Error(`wrangler 输出不是 JSON：${stdout.slice(0, 200)}`);
  return JSON.parse(stdout.slice(start));
}

async function wrangler(args) {
  const { stdout } = await run("npx", ["wrangler", ...args], {
    cwd: PROJECT,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 180_000,
  });
  return stdout;
}

async function loadPullRows() {
  const scope = LOCAL ? "--local" : "--remote";
  const sql =
    "SELECT installation_id, repo, pr_number, state FROM pulls " +
    "WHERE state != 'merged' ORDER BY installation_id, repo, pr_number";
  const stdout = await wrangler([
    "d1",
    "execute",
    DB,
    scope,
    "--json",
    "--command",
    sql,
  ]);
  const parsed = parseWranglerJson(stdout);
  const rows = parsed.flatMap((batch) => batch.results ?? []);
  return REPO_FILTER ? rows.filter((row) => row.repo === REPO_FILTER) : rows;
}

async function installationToken(jwt, installationId) {
  const response = await fetch(
    `${API}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "image-bot-cf-backfill-pull-states",
      },
    },
  );
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(
      `installation ${installationId} token: ${response.status} ${detail}`,
    );
  }
  const body = await response.json();
  if (typeof body?.token !== "string") {
    throw new Error(`installation ${installationId} token: 响应里没有 token`);
  }
  return body.token;
}

async function fetchPull(token, repo, prNumber) {
  const response = await fetch(`${API}/repos/${repo}/pulls/${prNumber}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "image-bot-cf-backfill-pull-states",
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`${repo}#${prNumber}: ${response.status} ${detail}`);
  }
  const body = await response.json();
  return {
    mergedAt: typeof body?.merged_at === "string" ? body.merged_at : null,
    closedAt: typeof body?.closed_at === "string" ? body.closed_at : null,
  };
}

function escapeSql(value) {
  return String(value).replaceAll("'", "''");
}

function buildUpdates(rows) {
  return rows
    .filter((row) => row.mergedAt)
    .map(
      (row) =>
        "UPDATE pulls SET state = 'merged', closed_at = " +
        `'${escapeSql(row.mergedAt)}' WHERE installation_id = ${row.installation_id} ` +
        `AND repo = '${escapeSql(row.repo)}' AND pr_number = ${row.pr_number} ` +
        "AND state != 'merged';",
    );
}

async function main() {
  const { appId, privateKey } = loadCredentials();
  const jwt = createAppJwt(appId, privateKey);
  const allRows = await loadPullRows();
  const rows = LIMIT > 0 ? allRows.slice(0, LIMIT) : allRows;

  if (rows.length === 0) {
    console.log("没有需要回填的 pulls 行（state != 'merged'）。");
    return;
  }

  const grouped = new Map();
  for (const row of rows) {
    const key = row.installation_id;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }

  const results = [];
  let errors = 0;
  for (const [installationId, group] of grouped) {
    let token;
    try {
      token = await installationToken(jwt, installationId);
    } catch (error) {
      errors += group.length;
      console.error(`✗ installation ${installationId}: ${error.message}`);
      continue;
    }

    for (const row of group) {
      try {
        const detail = await fetchPull(token, row.repo, row.pr_number);
        results.push({
          ...row,
          mergedAt: detail?.mergedAt ?? null,
          closedAt: detail?.closedAt ?? null,
          missing: detail === null,
        });
      } catch (error) {
        errors += 1;
        console.error(`✗ ${row.repo}#${row.pr_number}: ${error.message}`);
      }
    }
  }

  const byRepo = new Map();
  for (const row of results) {
    const entry = byRepo.get(row.repo) ?? { merged: 0, closed: 0, missing: 0 };
    if (row.missing) entry.missing += 1;
    else if (row.mergedAt) entry.merged += 1;
    else entry.closed += 1;
    byRepo.set(row.repo, entry);
  }

  console.log(`scope: ${LOCAL ? "local" : "remote"} ${DB}`);
  console.log(`rows checked: ${results.length}${LIMIT > 0 ? ` (limit ${LIMIT})` : ""}`);
  console.log(`errors: ${errors}`);
  for (const [repo, entry] of [...byRepo].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(
      `${repo}: merged=${entry.merged} closed=${entry.closed} missing=${entry.missing}`,
    );
  }

  const updates = buildUpdates(results);
  if (updates.length === 0) {
    console.log("没有 merged 行需要写回。");
    return;
  }

  if (!APPLY) {
    console.log(`\ndry-run: 将写回 ${updates.length} 行。前 10 条：`);
    for (const sql of updates.slice(0, 10)) console.log(`  ${sql}`);
    console.log("\n加 --apply 才会写远程 D1。");
    return;
  }

  const tmpDir = "/tmp/opencode";
  const file = resolve(tmpDir, `backfill-pull-states-${Date.now()}.sql`);
  writeFileSync(file, `${updates.join("\n")}\n`, "utf8");
  try {
    console.log(`\napplying ${updates.length} update(s)：${file}`);
    const scope = LOCAL ? "--local" : "--remote";
    const stdout = await wrangler(["d1", "execute", DB, scope, "--file", file]);
    console.log(stdout.trim());
  } finally {
    // 写库语句不含机密，但临时文件不该留着。
    try {
      unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

main().catch((error) => {
  console.error(`error: ${error?.message ?? error}`);
  process.exit(1);
});
