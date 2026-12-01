#!/usr/bin/env node
/**
 * 远程 D1 `sessions` 的静态加密断言（只读）。
 *
 * 为什么不用 vitest：单测跑在内存假 D1 上（`tests/auth.test.ts` 的 `createDb()`），
 * 它只能证明"按代码推理密文行会怎样"，证明不了**线上那几行**到底是不是密文、
 * secret 到底配没配。这条断言换成 ovserved 的真实行——真实列集合、真实时间戳格式、
 * 真实 `v1:` 密文——跑一次给一个退出码，可以进部署清单，也可以挂定时任务。
 *
 * 断言（任一条不满足 → exit 1）：
 *   1. `<remote>` 模式下线上 worker 必须有 `SESSION_ENCRYPTION_KEY` secret（否则整个
 *      库都是明文，加密代码根本没生效——这是最容易"以为有"的失败）。
 *   2. 每行 `user_token` 形如 `v1:<iv-b64>:<ct-b64>`：3 段、IV 解出 12 字节、
 *      密文 ≥ 16 字节（GCM tag）。
 *   3. 每行 `refresh_token` 非空时同样满足 (2)。
 *   4. `created_at` / `expires_at` / `token_expires_at`（非空时）可被 Date.parse，
 *      且 `expires_at > created_at`（时区/格式写错会在这里露出来）。
 *
 * 用法：
 *   node scripts/verify-sessions.mjs                  # 线上（默认）
 *   node scripts/verify-sessions.mjs --local          # 本地 D1，需配 --allow-plaintext
 *   node scripts/verify-sessions.mjs --allow-plaintext # 允许明文行（开发模式 / 迁移期）
 *   node scripts/verify-sessions.mjs --verbose        # 逐行打印（仍然不打 token 值）
 *
 * 从不打印 token 明文或密文全量，只打段数/长度。
 *
 * **边界（故意不做的）**：脚本没有密钥，所以只验密文的**形状**，验不了"这一行用当前
 * key 还解得开"。key 换过但行是旧 key 写的，形状照样通过——那种情况由清单 §1 的真实
 * OAuth 步骤兜底（登录后 `/api/me` 返回 200 就说明解开了）。
 */
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DB = process.env.SESSIONS_DB ?? "image-bot-db";

const argv = new Set(process.argv.slice(2));
const LOCAL = argv.has("--local");
const ALLOW_PLAINTEXT = argv.has("--allow-plaintext");
const VERBOSE = argv.has("--verbose");
const SCOPE = LOCAL ? ["--local"] : ["--remote"];

const failures = [];
const fail = (msg) => failures.push(msg);

/** wrangler --json 偶尔在前面带 warning 文本：从第一个 '[' 开始截。 */
function parseWranglerJson(stdout) {
  const start = stdout.indexOf("[");
  if (start < 0) throw new Error(`wrangler 输出不是 JSON：${stdout.slice(0, 200)}`);
  return JSON.parse(stdout.slice(start));
}

async function wrangler(args) {
  try {
    const { stdout } = await run("npx", ["wrangler", ...args], {
      cwd: PROJECT,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    return stdout;
  } catch (err) {
    const text = `${err.stdout ?? ""}${err.stderr ?? ""}${err.message ?? ""}`;
    if (/no such table: sessions/i.test(text)) {
      console.error(
        LOCAL
          ? "✗ 本地 D1 还没建表：先跑 `npm run db:local`"
          : "✗ 远程 D1 没有 sessions 表：库选错了吧（SESSIONS_DB=… 可覆盖）",
      );
      process.exit(1);
    }
    if (/not authenticated|please run .*wrangler login/i.test(text)) {
      console.error("✗ wrangler 未登录：`npx wrangler login` 后重试");
      process.exit(1);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 1. secret 存在性（只在 --remote 有意义：本地 .dev.vars 可以合法地没有）
// ---------------------------------------------------------------------------

async function checkSecret() {
  if (LOCAL) return;
  const out = await wrangler(["secret", "list"]);
  // 输出是 JSON 数组（也可能被 warning 前缀污染），按名字找。
  let names = [];
  try {
    names = parseWranglerJson(out).map((s) => s.name);
  } catch {
    names = [...out.matchAll(/"name"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  }
  if (!names.includes("SESSION_ENCRYPTION_KEY")) {
    fail(
      "线上 worker 缺 SESSION_ENCRYPTION_KEY secret —— 加密代码在跑，但等于没配（写路径仍是明文）",
    );
    return "absent";
  }
  return "present";
}

// ---------------------------------------------------------------------------
// 2. 行级断言
// ---------------------------------------------------------------------------

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** `v1:<iv>:<ct>` → { ivBytes, ctBytes } 或抛错原因。 */
function inspectCipher(value) {
  const parts = value.split(":");
  if (parts.length !== 3) return { error: `段数 ${parts.length}（应 3）` };
  const [prefix, iv, ct] = parts;
  if (prefix !== "v1") return { error: `前缀 "${prefix.slice(0, 8)}"（应 v1）` };
  if (!B64.test(iv) || !B64.test(ct)) return { error: "IV/密文不是 base64" };
  const ivBytes = Buffer.from(iv, "base64").length;
  const ctBytes = Buffer.from(ct, "base64").length;
  if (ivBytes !== 12) return { error: `IV ${ivBytes} 字节（应 12）` };
  if (ctBytes < 16) return { error: `密文 ${ctBytes} 字节（< GCM tag 16）` };
  return { ivBytes, ctBytes };
}

function isPlain(value) {
  return typeof value === "string" && value !== "" && !value.startsWith("v1:");
}

function checkRow(row, index) {
  const id = `#${index + 1}(${String(row.session_id).slice(0, 8)}…)`;
  const problems = [];

  // user_token：NOT NULL 列，必须存在
  if (typeof row.user_token !== "string" || row.user_token === "") {
    problems.push("user_token 为空");
  } else if (isPlain(row.user_token)) {
    if (!ALLOW_PLAINTEXT) {
      problems.push(`user_token 明文（长度 ${row.user_token.length}）`);
    }
  } else {
    const info = inspectCipher(row.user_token);
    if (info.error) problems.push(`user_token 密文格式：${info.error}`);
  }

  // refresh_token：可空；空 = 旧行（不刷新，靠上游 401 收口）
  if (row.refresh_token === null || row.refresh_token === "") {
    if (VERBOSE) console.log(`  ${id} refresh_token: 空（旧行）`);
  } else if (isPlain(row.refresh_token)) {
    if (!ALLOW_PLAINTEXT) {
      problems.push(`refresh_token 明文（长度 ${row.refresh_token.length}）`);
    }
  } else {
    const info = inspectCipher(row.refresh_token);
    if (info.error) problems.push(`refresh_token 密文格式：${info.error}`);
  }

  // 时间戳：格式 / 顺序
  const created = Date.parse(row.created_at);
  const expires = Date.parse(row.expires_at);
  if (!Number.isFinite(created)) problems.push(`created_at 不可解析：${row.created_at}`);
  if (!Number.isFinite(expires)) problems.push(`expires_at 不可解析：${row.expires_at}`);
  if (Number.isFinite(created) && Number.isFinite(expires) && expires <= created) {
    problems.push("expires_at ≤ created_at（时区/格式写错？）");
  }
  if (row.token_expires_at !== null && row.token_expires_at !== "") {
    const tokenExp = Date.parse(row.token_expires_at);
    if (!Number.isFinite(tokenExp)) {
      problems.push(`token_expires_at 不可解析：${row.token_expires_at}`);
    }
  }

  if (VERBOSE) {
    const shapeOf = (v) =>
      !v ? "空" : isPlain(v) ? `明文/${v.length}` : `密文/${v.length}`;
    console.log(
      `  ${id} login=${row.user_login} token=${shapeOf(row.user_token)} ` +
        `refresh=${shapeOf(row.refresh_token)} expires=${row.expires_at}`,
    );
  }
  for (const p of problems) fail(`${id} ${p}`);
  return problems.length === 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const SQL =
  "SELECT session_id, user_login, user_token, refresh_token, " +
  "token_expires_at, created_at, expires_at FROM sessions ORDER BY created_at DESC";

console.log(`sessions 加密断言 → ${LOCAL ? "本地 D1" : "远程 D1"} (${DB})`);
const secret = await checkSecret();
if (secret) console.log(`  SESSION_ENCRYPTION_KEY: ${secret === "present" ? "已配" : "缺失"}`);

const stdout = await wrangler(["d1", "execute", DB, ...SCOPE, "--json", "--command", SQL]);
const [{ results }] = parseWranglerJson(stdout);

let ok = 0;
for (const [i, row] of results.entries()) if (checkRow(row, i)) ok++;

const encrypted = results.filter((r) => String(r.user_token ?? "").startsWith("v1:")).length;
const plain = results.filter((r) => isPlain(r.user_token)).length;

console.log(`  行数 ${results.length}：密文 ${encrypted} / 明文 ${plain} / 通过 ${ok}`);

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 条断言失败：`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

if (results.length === 0) {
  console.log("  （0 行：库是空的，没有可断言的会话；不视为失败）");
}
console.log("\n✓ 全部通过");
