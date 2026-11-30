# Marketplace listing copy

**状态（2026-11-30 核对）**：线上 listing 仍是草稿——`isDraft: true`、`isPublic: false`
（公开页 `https://github.com/marketplace/image-bot-cf` 404）。核对方式（只读）：

```bash
gh api graphql -f query='query { marketplaceListing(slug:"image-bot-cf") {
  isDraft isPublic shortDescription fullDescription extendedDescription } }'
```

核对结果（2026-11-30 第二次，人工编辑后）：**Short / Full / Extended 三段与本文逐字一致**，
`fullDescription` 已无 “compresses every …”。listing 仍 `isDraft: true`、`isPublic: false`
（公开页 404），等 GitHub 审核/发布——文案已就绪，剩下的只是发布。

下面这段是应该粘贴进草稿的最终文案（GraphQL 没有编辑 listing 的 mutation，只能后台人工改）。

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
- **Coverage**：交付受预算约束，不是“找到就压完”——每片 200 图 / 10MB 源字节 / 正文 60k，每轮最多 20 片，余量延后到下一轮（DESIGN §14.13）；单产物 >20MB 走 REST（§14.14、§14.19）。因此不写 “every … it finds”。
- **Large images**：≥8MP 或 ≥15MB 走容器通道（§6.3）。
- **PR 模板**：`prTitle` / `prBody` 对所有套餐免费（D2/D17），但只覆盖标题与正文。

## 手工应用步骤

1. GitHub → `Alanpally` → Settings → Developer settings → GitHub Apps → **Image-Bot-CF** → Edit。
2. 打开 **Marketplace listing**，把上面三段分别粘到 Short / Full / Extended description。
3. Save（草稿状态可保存）；发布仍走 GitHub 审核。
4. 复核：再跑一次上面的 GraphQL 查询，确认 `fullDescription` 不再含 “compresses every”。
