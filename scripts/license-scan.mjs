#!/usr/bin/env node
/**
 * 依赖许可证 allowlist 扫描（LICENSES.md §4"冻结依赖清单"的 CI 落地）。
 *
 * 范围 = **package-lock.json 的生产依赖闭包**（根 `dependencies` 递归，与
 * `license-notices.mjs` 同口径）。不用 `npm ls --omit=dev`：npm 7+ 会把生产包的
 * peerDependencies 自动装进生产树，@sentry/cloudflare 的 peer（vite / wrangler）会
 * 把 sharp/libvips（LGPL）与 lightningcss（MPL）等 dev 工具链误报进来，而它们不会
 * 被 Worker bundle 引用。
 *
 * 许可证字段必须命中 allowlist；命中 GPL/AGPL/LGPL/MPL 即退出码 1。复合表达式拆词后
 * 每一项都须放行。
 *
 * 用法：node scripts/license-scan.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOW = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "CC0-1.0",
  "Zlib",
  "IJG",
  "BlueOak-1.0.0",
  "CC-BY-4.0",
  "CC-BY-3.0",
  "Python-2.0",
  "Unlicense",
]);

const FORBIDDEN = /GPL|AGPL|MPL|EUPL|SSPL|CPAL/i;

function licenseIds(pkg) {
  const raw = pkg.license ?? pkg.licenses;
  if (!raw) return [];
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  return text
    .split(/\b(?:OR|AND|WITH)\b/i)
    .map((part) => part.replace(/[()]/g, "").trim())
    .filter(Boolean);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const packages = lock.packages ?? {};

/** 生产依赖闭包（与 license-notices.mjs 相同：根 dependencies 递归）。 */
function productionClosure() {
  const seen = new Set();
  const walk = (deps) => {
    for (const name of Object.keys(deps ?? {})) {
      if (seen.has(name)) continue;
      seen.add(name);
      const entry = packages[`node_modules/${name}`];
      if (entry) walk(entry.dependencies);
    }
  };
  walk(packages[""]?.dependencies);
  return seen;
}

let failures = 0;
let checked = 0;
for (const name of [...productionClosure()].sort()) {
  const dir = join(root, "node_modules", name);
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    console.warn(`WARN  ${name}: unreadable package.json`);
    continue;
  }
  const ids = licenseIds(pkg);
  if (ids.length === 0) {
    console.warn(`WARN  ${name}: no license field`);
    continue;
  }
  checked += 1;
  for (const id of ids) {
    if (FORBIDDEN.test(id) || !ALLOW.has(id)) {
      failures += 1;
      console.error(`FAIL  ${name}: ${id}`);
    }
  }
}

console.log(`license-scan: ${checked} production packages checked, ${failures} failures`);
if (failures > 0) process.exit(1);
