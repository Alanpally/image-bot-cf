# Marketplace listing copy

**状态（2026-11-30 人工修改完成）**：线上 listing 的三段文案已按本文更新并提交审核——
`isDraft: false`、`isPublic: false`（非草稿、未公开 = 审核中；公开页
`https://github.com/marketplace/image-bot-cf` 暂 404）。核对方式（只读，一条命令给结论）：

```bash
npm run verify:listing          # 三段逐字比对 + 打印 isDraft/isPublic；退出码 0 = 一致
npm run verify:listing -- --dump   # 只打印线上原文（排查用）
```

底层还是同一条 GraphQL 查询（`scripts/verify-listing.mjs`），只是把"肉眼比对三段长文本"换成
逐行 diff —— 这一步以前是手工的，2026-11-30 的旧文案残留正是这样漏掉的。

核对结果（2026-11-30，人工编辑后）：**Short / Full / Extended 三段与本文逐字一致**，
`fullDescription` 已无旧版 “compresses every PNG, JPEG, GIF and SVG it finds”。
剩余外部事项只有 GitHub 审核通过后的公开发布，文案无需再改。

以下为线上生效文案的正本（GraphQL 只有读接口，后续改动仍需后台人工编辑）。

## Short description

```text
Automatically compresses images and opens pull requests with the savings
```

## Full description

```text
Image-Bot-CF watches your repository for image changes and optimizes the PNG, JPEG, GIF and SVG images it supports — lossless by default, with lossy JPEG/PNG/GIF available via `aggressiveCompression` — then opens one or more pull requests with the smaller files. Smaller storage, faster pages, zero manual work.
```

## Extended description

```text
- Works on push — any commit that adds or changes images triggers an optimization run
- Safe by contract — a file is replaced only when the result is strictly smaller, and every raster image is re-decoded to confirm it is intact
- PNG, JPEG, GIF and SVG supported; WebP is left untouched. Very large images (≥8MP or ≥15MB) go through a memory-safe container path
- Scales to large repositories — a run is split into `imgbot`, `imgbot-2`, … (up to 20 PRs per run, 200 images per PR by default); files that do not fit this run are deferred to the next one instead of being skipped
- Skip files, set a savings threshold, or switch to lossy compression with a simple `.imgbotconfig` in your repository
- Custom PR title and body via `.imgbotconfig` — `{optimization_ratio}` and `{optimization_details}` expand at runtime; free on every plan
- Open source, runs on Cloudflare, with a live dashboard showing runs, savings and pull requests
```

## Why this wording

- **Formats**：`IMAGE_EXTENSIONS` = `png/jpg/jpeg/gif/svg`（`src/ingress/events.ts`）；WebP 三层入口都拒绝（DESIGN §6.5），所以写 “the … images it supports” + “WebP is left untouched”。
- **Coverage**：交付受预算约束，不是“找到就压完”——每片 200 图 / 20MB 源字节 / 正文 60k，每轮最多 20 片，余量延后到下一轮（DESIGN §14.13、§14.20）；单产物 >20MB 不再交付，跳过并在 PR body 披露（§14.23）。因此不写 “every … it finds”。
- **Large images**：≥8MP 或 ≥15MB 走容器通道（§6.3）。
- **PR 模板**：`prTitle` / `prBody` 对所有套餐免费（D2/D17），但只覆盖标题与正文。

## 手工应用步骤

1. ~~GitHub → `Alanpally` → Settings → Developer settings → GitHub Apps → **Image-Bot-CF** → Edit。~~
2. ~~打开 **Marketplace listing**，把上面三段分别粘到 Short / Full / Extended description。~~
3. ~~Save（草稿状态可保存）；发布仍走 GitHub 审核。~~（2026-11-30 已完成：已保存并提交审核）
4. ✅ 复核：GraphQL 查询三段逐字一致，`fullDescription` 已无 “compresses every”。
