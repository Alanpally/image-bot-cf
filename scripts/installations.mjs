#!/usr/bin/env node
/**
 * 打印 GitHub App 当前 installations 数量。
 *
 * 凭据来源：仓库根 `.dev.vars`（不提交），`GITHUB_APP_ID` / `GITHUB_PRIVATE_KEY`
 * 可被同名环境变量覆盖。只读 GitHub API，不写任何状态。
 *
 *   node scripts/installations.mjs          # 人类可读报告
 *   node scripts/installations.mjs --json   # 机器可读 JSON
 *
 * 从不打印私钥或 JWT。
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.github.com";
const PER_PAGE = 100;
const TARGET = 100;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_VARS = resolve(REPO_ROOT, ".dev.vars");

/**
 * 解析 `KEY=VALUE` 行：跳过 `#` 注释与空行，剥掉配对的单/双引号。
 * 支持多行 PEM（`.dev.vars.example` 允许整段多行或 `\n` 转义）：
 * 值以引号开头但该行未闭合时，继续累积到闭合引号所在行。
 */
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
      // 未加引号的多行 PEM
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

  // `.dev.vars` 里通常把换行写成字面量 `\n`
  if (privateKey.includes("\\n")) {
    privateKey = privateKey.replace(/\\n/g, "\n");
  }

  return { appId, privateKey };
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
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

async function fetchInstallations(jwt) {
  const installations = [];
  for (let page = 1; ; page++) {
    const url = `${API}/app/installations?per_page=${PER_PAGE}&page=${page}`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "image-bot-cf-installations",
      },
    });

    if (response.status === 401 || response.status === 403) {
      const hint =
        response.status === 401
          ? "JWT 被拒绝——检查 GITHUB_APP_ID 是否与该私钥属于同一个 GitHub App。"
          : "GitHub 拒绝了请求（也可能是 API 速率限制）——检查 GITHUB_APP_ID / GITHUB_PRIVATE_KEY。";
      fail(
        `GitHub API ${response.status} ${response.statusText}：${hint}\n` +
          "凭据来自仓库根 `.dev.vars`（GITHUB_APP_ID / GITHUB_PRIVATE_KEY），" +
          "或同名环境变量。",
      );
    }

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      fail(`GitHub API ${response.status} ${response.statusText}: ${detail}`);
    }

    const batch = await response.json();
    if (!Array.isArray(batch)) fail("GitHub API 返回了非数组响应。");

    installations.push(...batch);
    if (batch.length < PER_PAGE) break;
  }
  return installations;
}

function summarize(installations) {
  const rows = installations.map((item) => ({
    id: item.id,
    login: item.account?.login ?? "(unknown)",
    type: item.account?.type ?? "User",
    suspended: item.suspended === true || item.suspended_at != null,
  }));

  const organizations = rows.filter((row) => row.type === "Organization").length;
  const users = rows.filter((row) => row.type === "User").length;
  const suspended = rows.filter((row) => row.suspended).length;
  const total = rows.length;

  return {
    total,
    organizations,
    users,
    suspended,
    remaining: Math.max(0, TARGET - total),
    installations: rows,
  };
}

async function main() {
  const { appId, privateKey } = loadCredentials();
  const jwt = createAppJwt(appId, privateKey);
  const summary = summarize(await fetchInstallations(jwt));

  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  console.log(`installations: ${summary.total}`);
  console.log(`organizations: ${summary.organizations}`);
  console.log(`users: ${summary.users}`);
  console.log(`suspended: ${summary.suspended}`);
  console.log(`remaining to ${TARGET}: ${summary.remaining}`);
  console.log("");
  for (const row of summary.installations) {
    console.log(`${row.login} ${row.type} ${row.id}`);
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
