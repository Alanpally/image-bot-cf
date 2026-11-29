#!/usr/bin/env node
/**
 * 探针：量 GraphQL `createCommitOnBranch` 的请求体上限（DESIGN §14.19）。
 *
 * ⚠️ **本机跑不出权威结论**：GitHub 边缘对请求体上传有约 **10s** 的耐心，超时直接 499
 * （`size_upload` 停在半路）。实测本机上行 ~230KB/s → 超过 ~2MB body 必然 499，看起来像
 * 体积上限，其实是超时（节流实验：2.0MB body @400KB/s 通过；1.3MB body @110KB/s 499）。
 * 要定上限必须由**生产发送方（Worker）**打点：2026-11-29 用一次性 Worker 测到 22MB 源
 * （30.8MB body）仍 `verified: true`，40MB 源（55.9MB body）返回
 * `The request payload cannot be larger than 45MB`。
 *
 * 本脚本仍然有用：验证**字段/格式/签名**是否正确（小体积，≤2MB），以及在同样网络条件下
 * 复现 499 的形状。升序打多个体积，首次失败即停，收尾删临时分支。
 *
 * 安全性：
 * - 分支是**非默认分支** → `src/ingress/events.ts` 只认 `refs/heads/{default_branch}`，
 *   不会触发任何 run（webhook 会投递，但被判为无关事件）。
 * - 内容是不可压缩的随机字节，避免服务端去重/压缩干扰体积结论。
 * - blob 在分支删除后成为不可达对象，由 GitHub 自行回收。
 *
 * 用法：
 *   node scripts/probe-graphql-limit.mjs --dry-run      # 只读：打印计划与实际目标仓
 *   node scripts/probe-graphql-limit.mjs                # 真跑（默认 1,1.5,2MB 源，本机上限内）
 *   PROBE_SIZES_MB=1,1.5,1.8 PROBE_FILES=2 node scripts/probe-graphql-limit.mjs
 *
 * 环境变量：PROBE_REPO（默认 AlanVane/org-notes）、PROBE_INSTALLATION_ID、
 *           PROBE_SIZES_MB（逗号分隔的源 MB）、PROBE_FILES（每个 payload 拆成几个文件）。
 * 从不打印私钥/secret。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DRY_RUN = process.argv.includes("--dry-run");

/* ---------------------------- 凭据（同 trigger-real） ---------------------------- */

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
const signingInput = `${b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64u(
  JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 600, iss: vars.GITHUB_APP_ID }),
)}`;
const jwt = `${signingInput}.${cryptoSign("sha256", Buffer.from(signingInput), key).toString(
  "base64url",
)}`;

const USER_AGENT = "image-bot-cf-probe";

async function rest(method, path, body, token) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token ?? jwt}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** GraphQL 探针：自己吞掉 HTTP 错误，把状态码当成数据返回。 */
async function graphql(query, variables, token, timeoutMs) {
  const started = Date.now();
  try {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": USER_AGENT,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const interesting = [
      "x-github-request-id",
      "server",
      "content-length",
      "x-github-media-type",
    ]
      .map((h) => {
        const v = res.headers.get(h);
        return v ? `${h}=${v}` : null;
      })
      .filter(Boolean)
      .join(" ");
    return { status: res.status, text, headers: interesting, elapsedMs: Date.now() - started };
  } catch (err) {
    return {
      status: 0,
      text: `network/timeout: ${err?.name ?? "error"}: ${String(err?.message ?? err)}`,
      elapsedMs: Date.now() - started,
    };
  }
}

/* ------------------------------- 探针参数 ------------------------------- */

const INSTALLATION_ID = Number(process.env.PROBE_INSTALLATION_ID ?? 182631252);
const [OWNER, NAME] = (process.env.PROBE_REPO ?? "AlanVane/org-notes").split("/");
const REPO = `${OWNER}/${NAME}`;
const SIZES_MB = (process.env.PROBE_SIZES_MB ?? "1,1.5,2")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0)
  .sort((a, b) => a - b);
const FILES = Math.max(1, Number(process.env.PROBE_FILES ?? 1));
/** 单次上传的耐心：大 payload 在慢上行链路上要几分钟，服务端处理也慢。 */
const TIMEOUT_MS = 300_000;

const MUTATION = `mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid url }
  }
}`;

const branch = `probe/graphql-limit-${Date.now()}`;
const { token } = await rest("POST", `/app/installations/${INSTALLATION_ID}/access_tokens`);
const repo = await rest("GET", `/repos/${REPO}`, null, token);
const defaultBranch = repo?.default_branch;
if (!defaultBranch) throw new Error(`cannot resolve default branch for ${REPO}`);
const head0 = (await rest("GET", `/repos/${REPO}/git/ref/heads/${defaultBranch}`, null, token))
  .object.sha;

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)}MB`;

console.log(`[probe] ${REPO}@${defaultBranch} base=${head0.slice(0, 7)} branch=${branch}`);
console.log(
  `[probe] 源体积: ${SIZES_MB.map((s) => `${s}MB`).join(" → ")}，每个 payload ${FILES} 个文件`,
);
console.log(`[probe] body ≈ 源体积 × 4/3（base64）+ JSON 壳`);

if (DRY_RUN) {
  for (const sizeMb of SIZES_MB) {
    const rawBytes = sizeMb * 1024 * 1024;
    const bodyBytes = Math.ceil(rawBytes / 3) * 4 + 1024;
    console.log(`[dry-run] ${sizeMb}MB 源 → body ≈ ${mb(bodyBytes)}`);
  }
  console.log("[dry-run] 未写入分支，也未提交");
  process.exit(0);
}

await rest("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${branch}`, sha: head0 }, token);

/** 一个 payload：把 rawBytes 均分到 FILES 个 $(random) 文件。 */
function buildAdditions(sizeMb, index) {
  const rawBytes = sizeMb * 1024 * 1024;
  const per = Math.floor(rawBytes / FILES);
  const additions = [];
  for (let i = 0; i < FILES; i += 1) {
    additions.push({
      path: `probe/${sizeMb}mb-${index}-${i}.bin`,
      contents: randomBytes(i === FILES - 1 ? rawBytes - per * (FILES - 1) : per).toString("base64"),
    });
  }
  return additions;
}

const results = [];
let head = head0;
let stopped = false;

for (const [index, sizeMb] of SIZES_MB.entries()) {
  if (stopped) break;
  const additions = buildAdditions(sizeMb, index);
  const input = {
    // 字段名是 `repositoryNameWithOwner`（GraphQL CommittableBranch）；写 `repository`
    // 会得到 "provided invalid value for branch"，而错误体会把整个 input 回显 →
    // 大 payload 的错误响应本身也巨大（曾观测为 499）。
    branch: { repositoryNameWithOwner: REPO, branchName: branch },
    message: { headline: `probe graphql limit ${sizeMb}MB` },
    fileChanges: { additions },
    expectedHeadOid: head,
  };
  const bodyBytes = Buffer.byteLength(JSON.stringify({ query: MUTATION, variables: { input } }));
  process.stdout.write(`[probe] ${sizeMb}MB 源 / body ${mb(bodyBytes)} … `);

  let r = await graphql(MUTATION, { input }, token, TIMEOUT_MS);
  // 只对"没拿到响应"重试；4xx/5xx 是真实结论，重试只是浪费几分钟上行。
  const transient = r.status === 0;
  if (transient) {
    process.stdout.write(`(${r.status || "timeout"}) 重试一次 … `);
    r = await graphql(MUTATION, { input }, token, TIMEOUT_MS);
  }

  let oid = null;
  let verified = null;
  let error = null;
  if (r.status === 200) {
    const parsed = JSON.parse(r.text);
    oid = parsed?.data?.createCommitOnBranch?.commit?.oid ?? null;
    error = parsed?.errors?.map((e) => e.message).join("; ") ?? null;
    if (oid) {
      const commit = await rest("GET", `/repos/${REPO}/git/commits/${oid}`, null, token);
      verified = commit?.verification?.verified === true;
    }
  } else {
    error = r.text.slice(0, 200).replace(/\s+/g, " ");
  }

  const ok = Boolean(oid);
  console.log(
    ok
      ? `ok ${oid.slice(0, 7)} verified=${verified}`
      : `FAIL ${r.status} ${r.headers ?? ""} ${error ?? ""}`,
  );
  results.push({ sizeMb, bodyBytes, status: r.status, elapsedMs: r.elapsedMs, ok, oid, verified, error });
  if (ok) head = oid;
  else stopped = true;
}

await rest("DELETE", `/repos/${REPO}/git/refs/heads/${branch}`, null, token);

const okOnes = results.filter((r) => r.ok);
const failed = results.find((r) => !r.ok);
console.log("\n[probe] 结果");
console.table(
  results.map((r) => ({
    源MB: r.sizeMb,
    bodyMB: (r.bodyBytes / 1024 / 1024).toFixed(1),
    HTTP: r.status,
    耗时s: (r.elapsedMs / 1000).toFixed(1),
    结果: r.ok ? "ok" : "fail",
    Verified: r.verified === null ? "-" : String(r.verified),
  })),
);
console.log(`[probe] 临时分支 ${branch} 已删除`);

if (failed) {
  const last = okOnes.at(-1);
  console.log(`[probe] 硬边界：${failed.sizeMb}MB 源（body ${mb(failed.bodyBytes)}）失败 —— ${failed.error ?? ""}`);
  if (last) console.log(`[probe] 最后一次成功：${last.sizeMb}MB 源（body ${mb(last.bodyBytes)}）`);
} else {
  console.log(`[probe] 全部成功，上限 > ${SIZES_MB.at(-1)}MB 源 —— 需要加大 PROBE_SIZES_MB 再测`);
}

if (okOnes.length && okOnes.every((r) => r.verified === true)) {
  console.log("[probe] 所有成功的大 commit 都是 verified:true（GitHub 亲签对大 payload 同样生效）");
} else if (okOnes.some((r) => r.verified === false)) {
  console.log("[probe] ⚠️ 有大 commit 未通过签名校验 —— 抬预算前必须先查清原因");
}
