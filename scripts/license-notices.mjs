#!/usr/bin/env node
/**
 * 传递依赖的许可证清单生成/校验（LICENSES.md §1「自动清单」的落地）。
 *
 * 为什么需要它：`THIRD_PARTY_NOTICES.md` 逐条收录的是**直接集成**的组件（`@jsquash/*`、
 * svgo、gifenc、omggif、isomorphic-git、containers，以及 vendored wasm）。但生产依赖树
 * 还有 60+ 个传递包（svgo 与 isomorphic-git 各自的依赖），它们的版权行散落在
 * 每个包的 `node_modules/<name>/LICENSE`，谁也没有把它们**列出来**过；LICENSES.md §1 曾经指向
 * 「§4 第 1 条的自动清单」，而那一节讲的是 allowlist 扫描，并不产出清单（悬空引用）。
 *
 * 本脚本从 `package-lock.json` 出发走**生产依赖闭包**（与 `license-scan.mjs` 同口径：
 * `dependencies` 递归，不含 devDependencies），逐个读 `node_modules/<name>/package.json`
 * 的 license 字段与 `LICENSE*` 文件里的版权行，产出 Markdown 表格。
 *
 * 用法：
 *   node scripts/license-notices.mjs            # 打印到 stdout
 *   node scripts/license-notices.mjs --check    # 与 THIRD_PARTY_NOTICES.md 里的区块比对
 *
 * `--check` 的比对是**逐行精确**：把生成结果与文件里 `<!-- notices:transitive:begin -->`
 * 与 `<!-- notices:transitive:end -->` 之间的内容比较，不一致即退出码 1（文档落后于依赖树）。
 *
 * 不判断许可证"是否宽松"——那是 `scripts/license-scan.mjs` 的职责（allowlist + copyleft 拦截）。
 * 这里只负责"把随分发的版权行列全"，所以对读不到 LICENSE 的包直接标记，让人去补。
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOTICES = join(PROJECT, "THIRD_PARTY_NOTICES.md");
const BEGIN = "<!-- notices:transitive:begin -->";
const END = "<!-- notices:transitive:end -->";

/** 直接集成的组件：已由 THIRD_PARTY_NOTICES.md 的正文逐条收录（含 codec 专项文本）。 */
const DIRECT = new Set([
  "@cloudflare/containers",
  "@jsquash/jpeg",
  "@jsquash/oxipng",
  "@jsquash/png",
  "gifenc",
  "isomorphic-git",
  "omggif",
  "svgo",
]);

const lock = JSON.parse(readFileSync(join(PROJECT, "package-lock.json"), "utf8"));
const packages = lock.packages ?? {};

/** 生产依赖闭包（含直接依赖本身）。 */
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

/** 从包内 LICENSE 文件里取版权行（没有就返回 author，让读者知道归属）。 */
function copyrightLine(name) {
  const dir = join(PROJECT, "node_modules", name);
  if (!existsSync(dir)) return { error: "not installed" };
  const author = (() => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const value =
        typeof pkg.author === "string"
          ? pkg.author
          : pkg.author?.name
            ? `${pkg.author.name}${pkg.author.email ? ` <${pkg.author.email}>` : ""}`
            : null;
      return value;
    } catch {
      return null;
    }
  })();

  const candidates = readdirSync(dir).filter((file) =>
    /^(licen[cs]e|copying|notice)(\..*)?$/i.test(file),
  );
  if (candidates.length === 0) {
    return { missing: true, author };
  }

  const holdsCopyright = (line) =>
    /^\s*Copyright\b/.test(line) || /©/.test(line);

  for (const file of candidates) {
    const lines = readFileSync(join(dir, file), "utf8").split(/\r?\n/);
    const index = lines.findIndex(
      (line) => holdsCopyright(line) && !/shall mean/i.test(line),
    );
    if (index < 0) continue;

    // 版权块可能连续多行（如 "Copyright (c) X\nCopyright (c) Y"）。
    const block = [];
    for (let i = index; i < lines.length && block.length < 4; i += 1) {
      const line = lines[i].trim();
      if (line === "" || !holdsCopyright(line)) break;
      block.push(line);
    }
    return { file, line: block.join(" / ") };
  }
  return { noLine: true, author };
}

function licenseOf(name) {
  const entry = packages[`node_modules/${name}`];
  const inline = entry?.license;
  if (inline) return inline;
  const dir = join(PROJECT, "node_modules", name);
  if (!existsSync(dir)) return "unknown";
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).license ?? "unknown";
  } catch {
    return "unknown";
  }
}

function generate() {
  const names = [...productionClosure()]
    .filter((name) => !DIRECT.has(name))
    .sort();

  const rows = names.map((name) => {
    const version = packages[`node_modules/${name}`]?.version ?? "?";
    const license = licenseOf(name);
    const copy = copyrightLine(name);
    const text = copy.error
      ? `**missing** (${copy.error})`
      : copy.missing
        ? `no LICENSE file shipped; author = ${copy.author ?? "not declared"}`
        : copy.noLine
          ? `LICENSE has no copyright line; author = ${copy.author ?? "not declared"}`
          : copy.line;
    return `| \`${name}\` | ${version} | ${license} | ${text.replace(/\|/g, "\\|")} |`;
  });

  return [
    "| 包 | 版本 | 许可证 | 版权行 |",
    "| --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function readBlock() {
  if (!existsSync(NOTICES)) return null;
  const text = readFileSync(NOTICES, "utf8");
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start < 0 || end < 0) return null;
  return text.slice(start + BEGIN.length, end).replace(/^\n+|\n+$/g, "");
}

/** 归一化表格：忽略列对齐用的多余空格（文档里会被格式化器重排）。 */
function normalizeTable(block) {
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) =>
      line
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => {
          const trimmed = cell.trim().replace(/\s+/g, " ");
          // 分隔行（`---` / `:---:`）只表示对齐，不参与比较。
          return /^:?-+:?$/.test(trimmed) ? "---" : trimmed;
        })
        .join(" | "),
    )
    .join("\n");
}

const generated = generate();

if (process.argv.includes("--check")) {
  const committed = readBlock();
  if (committed === null) {
    console.error(
      `✗ THIRD_PARTY_NOTICES.md 缺少 ${BEGIN} … ${END} 区块`,
    );
    process.exit(1);
  }
  const want = normalizeTable(generated).split("\n");
  const have = normalizeTable(committed).split("\n");
  if (want.join("\n") !== have.join("\n")) {
    console.error(
      "✗ 传递依赖清单与 package-lock.json 不一致：跑 `node scripts/license-notices.mjs` 后按输出更新区块",
    );
    const a = have;
    const b = want;
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      if (a[i] !== b[i]) {
        console.error(`  首个差异在第 ${i + 1} 行`);
        console.error(`    文件: ${a[i] ?? "(缺失)"}`);
        console.error(`    生成: ${b[i] ?? "(缺失)"}`);
        break;
      }
    }
    process.exit(1);
  }
  console.log(`license-notices: ${want.length - 2} 个传递包与文档一致`);
  process.exit(0);
}

console.log(generated);
