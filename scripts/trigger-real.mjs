#!/usr/bin/env node
/**
 * 真仓 e2e 仪式：在测试仓默认分支上造一次**真实提交**，触发完整链路
 * GitHub push → webhook → run → （必要时）PR。
 *
 * 与 `scripts/chaos-webhook.mjs` 的分工：chaos 自己伪造 webhook 打入口，只验证 ingress；
 * 本脚本从 GitHub 侧真提交，连投递、delivery id、installation token 一起验证。
 *
 * 步骤：App JWT → installation token → 读默认分支上现有的 `.imgbotconfig`
 * → 注入随机 `x-trigger`（未知键被解析器忽略，但必产生真实 diff）→ blob/tree/commit
 * → 快进默认分支。**空 diff 提交会被正确过滤**，所以随机标记是必须的，不是噪音。
 *
 * ⚠️ 会真写一个 commit 到目标仓的默认分支。默认目标是测试仓 `AlanVane/org-notes`；
 * 用 `CHAIN_REPO=owner/name`、`CHAIN_INSTALLATION_ID=…` 覆盖。先 `--dry-run` 看计划
 * （只读，不写 ref）。
 *
 * 从不打印私钥/secret。
 */
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DRY_RUN = process.argv.includes("--dry-run");

/** 只读 GitHub API；`token` 缺省时用 App JWT（只有 `/app/*` 端点认）。 */
const raw = readFileSync(`${PROJECT}/.dev.vars`, "utf8");
const vars = {};
let current = null;
for (const line of raw.split("\n")) {
  if (current) {
    const done = line.trimEnd().endsWith('"');
    vars[current] += `\n${done ? line.trimEnd().slice(0, -1) : line}`;
    if (done) current = null;
    continue;
  }
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (!m) continue;
  const v = m[2].trim();
  if (v.startsWith('"') && v.length > 1 && v.endsWith('"')) {
    vars[m[1]] = v.slice(1, -1).replace(/\\n/g, "\n");
  } else if (v.startsWith('"')) {
    vars[m[1]] = v.slice(1).replace(/\\n/g, "\n");
    current = m[1];
  } else {
    vars[m[1]] = v;
  }
}

const key = createPrivateKey(vars.GITHUB_PRIVATE_KEY);
const b64u = (b) => Buffer.from(b).toString("base64url");
const nowSeconds = Math.floor(Date.now() / 1000);
const signingInput = `${b64u(
  JSON.stringify({ alg: "RS256", typ: "JWT" }),
)}.${b64u(
  JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 600, iss: vars.GITHUB_APP_ID }),
)}`;
const jwt = `${signingInput}.${cryptoSign(
  "sha256",
  Buffer.from(signingInput),
  key,
).toString("base64url")}`;

const USER_AGENT = "image-bot-cf-trigger";
async function gh(method, path, body, token) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token ?? jwt}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) : null;
}

const INSTALLATION_ID = Number(process.env.CHAIN_INSTALLATION_ID ?? 182631252);
const [OWNER, NAME] = (process.env.CHAIN_REPO ?? "AlanVane/org-notes").split("/");
const CONFIG_PATH = ".imgbotconfig";

const { token } = await gh("POST", `/app/installations/${INSTALLATION_ID}/access_tokens`);
const repo = await gh("GET", `/repos/${OWNER}/${NAME}`, null, token);
const branch = process.env.CHAIN_BRANCH ?? repo?.default_branch;
if (!branch) throw new Error("cannot resolve default branch");

// 读现有配置并只注入标记 —— 整份重写会抹掉用户的自定义字段。
let config = {};
try {
  const existing = await gh(
    "GET",
    `/repos/${OWNER}/${NAME}/contents/${CONFIG_PATH}?ref=${encodeURIComponent(branch)}`,
    null,
    token,
  );
  const text = Buffer.from(existing.content ?? "", "base64").toString("utf8");
  const parsed = JSON.parse(text);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed;
} catch (err) {
  // 文件不存在（404）→ 用空对象；解析失败则中止，避免把用户配置冲成默认值。
  if (!String(err?.message ?? "").includes("404")) throw err;
}
config["x-trigger"] = Date.now();

const content = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
const blob = await gh(
  "POST",
  `/repos/${OWNER}/${NAME}/git/blobs`,
  { content: content.toString("base64"), encoding: "base64" },
  token,
);
const baseTree = await gh("GET", `/repos/${OWNER}/${NAME}/git/trees/${branch}`, null, token);
const tree = await gh(
  "POST",
  `/repos/${OWNER}/${NAME}/git/trees`,
  {
    base_tree: baseTree.sha,
    tree: [{ path: CONFIG_PATH, sha: blob.sha, mode: "100644", type: "blob" }],
  },
  token,
);
const parent = await gh("GET", `/repos/${OWNER}/${NAME}/git/ref/heads/${branch}`, null, token);
const commit = await gh(
  "POST",
  `/repos/${OWNER}/${NAME}/git/commits`,
  { message: "Trigger run (config refresh)", tree: tree.sha, parents: [parent.object.sha] },
  token,
);

if (DRY_RUN) {
  console.log(
    `[dry-run] ${OWNER}/${NAME}@${branch}: ${parent.object.sha.slice(0, 7)} → ${commit.sha.slice(0, 7)}（未更新 ref）`,
  );
  console.log(`[dry-run] ${CONFIG_PATH} 将写入: ${content.toString("utf8").trim()}`);
  process.exit(0);
}

await gh(
  "PATCH",
  `/repos/${OWNER}/${NAME}/git/refs/heads/${branch}`,
  { sha: commit.sha, force: false },
  token,
);
console.log(`real push ok: ${OWNER}/${NAME}@${branch} head=${commit.sha}`);
