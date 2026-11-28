#!/usr/bin/env node
/**
 * R9 混沌用例：webhook 重复投递 / 伪造签名（DESIGN §4.1.3–4.1.4、§9-R9）。
 *
 * 直接打生产的 `POST /api/hook`（HMAC 用 `.dev.vars` 里的 `GITHUB_WEBHOOK_SECRET` 签），
 * 四个场景与期望：
 *
 *   A. 首次投递（delivery=D1）        → 202 `queued:1`
 *   B. 同一 D1 原样重投               → 202 `duplicate:true`（`deliveries` 去重，不入队）
 *   C. 同一 payload 换新 D2           → 202 `queued:1`（幂等交给 RepoLock：允许再跑一次，
 *                                       但不得开出第二个 PR）
 *   D. 签名错误的 D3                  → 401 `unauthorized`（fail-closed，且不落 deliveries）
 *
 * 另有 `CHAOS_MODE=stale`（R9 后半 · 乱序/重投旧事件）：把 `after` 指向**上一个 commit**，
 * 期望 run 以 `skipped_guard` + `error=stale_base` 收尾，且不建/不动 `imgbot` 分支。
 *
 * **会触发真实 run**（每次都会扫一遍仓库，缓存命中则 `skipped_nochange`）。默认目标是
 * `AlanVane/org-notes`，可用 `CHAOS_REPO=owner/name`、`CHAOS_INSTALLATION_ID=…` 覆盖；
 * payload 只声明 `.imgbotconfig` 变更、`after` 指向目标 commit，不产生新提交。
 *
 * 从不打印私钥/secret；只在最后打印三个 delivery id 供对账。
 */
import { createHmac, createPrivateKey, randomUUID, sign as cryptoSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = process.env.CHAOS_HOOK ?? "https://imgbot.alanpally.com/api/hook";
const INSTALLATION_ID = Number(process.env.CHAOS_INSTALLATION_ID ?? 182631252);
const [OWNER, REPO] = (process.env.CHAOS_REPO ?? "AlanVane/org-notes").split("/");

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
const now = Math.floor(Date.now() / 1000);
const si = `${b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64u(
  JSON.stringify({ iat: now - 60, exp: now + 600, iss: vars.GITHUB_APP_ID }),
)}`;
const jwt = `${si}.${cryptoSign("sha256", Buffer.from(si), key).toString("base64url")}`;

async function gh(method, path, token) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token ?? jwt}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "image-bot-cf-chaos",
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const MODE = process.env.CHAOS_MODE ?? "duplicate";

const { token } = await gh("POST", `/app/installations/${INSTALLATION_ID}/access_tokens`);
const ref = await gh("GET", `/repos/${OWNER}/${REPO}/git/ref/heads/master`, token);
const headSha = ref?.object?.sha;
if (!headSha) throw new Error("cannot resolve head sha");

// stale 模式：取上一个 commit 当 `after`（= 旧事件的 base_sha）。
let afterSha = headSha;
if (MODE === "stale") {
  const commits = await gh("GET", `/repos/${OWNER}/${REPO}/commits?per_page=2`, token);
  afterSha = commits?.[1]?.sha;
  if (!afterSha) throw new Error("no older commit found");
}

const payload = {
  ref: "refs/heads/master",
  before: afterSha,
  after: afterSha,
  created: false,
  deleted: false,
  forced: false,
  repository: {
    full_name: `${OWNER}/${REPO}`,
    default_branch: "master",
    private: false,
  },
  installation: { id: INSTALLATION_ID },
  commits: [{ id: headSha, added: [], modified: [".imgbotconfig"], removed: [] }],
  head_commit: { id: headSha },
};

const body = JSON.stringify(payload);
const goodSig =
  "sha256=" + createHmac("sha256", vars.GITHUB_WEBHOOK_SECRET).update(body).digest("hex");

async function deliver(label, deliveryId, signature) {
  const res = await fetch(HOOK, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signature,
      "user-agent": "GitHub-Hookshot/chaos",
    },
    body,
  });
  const text = await res.text();
  console.log(`${label} id=${deliveryId} → ${res.status} ${text}`);
  return { status: res.status, text };
}

console.log(`mode=${MODE} target=${OWNER}/${REPO} head=${headSha} after=${afterSha}`);

if (MODE === "stale") {
  const d = randomUUID();
  await deliver("S stale-base", d, goodSig);
  console.log(JSON.stringify({ mode: MODE, delivery: d, afterSha, headSha }));
} else {
  const d1 = randomUUID();
  const d2 = randomUUID();
  const d3 = randomUUID();

  await deliver("A first-delivery          ", d1, goodSig);
  await deliver("B same-delivery-again     ", d1, goodSig);
  await deliver("C new-delivery-same-payload", d2, goodSig);
  await deliver("D bad-signature           ", d3, "sha256=" + "0".repeat(64));

  console.log(JSON.stringify({ d1, d2, d3 }));
}
