# AGENTS.md

Imgbot（GitHub 图片优化机器人）在 Cloudflare 上的完整重建：GitHub App → webhook → 优化图片 → 开 PR，UX 与原版逐字对等。

**Spec**（设计与偏差登记、实测考据）：`DESIGN.md` —— 改动管道语义前、实现与文档冲突时、需要架构决策依据时读它；你发现的设计偏差也写回它。

## Agent skills

### Issue tracker

issue 存在本仓库的 GitHub Issues（`Alanpally/image-bot-cf`，走 `gh` CLI）。详见 `docs/agents/issue-tracker.md`。

### Triage labels

沿用五个默认 triage 标签：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。详见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文（single-context）：根目录 `GLOSSARY.md` + `docs/adr/`。详见 `docs/agents/domain.md`。

## 校验与部署

```bash
npm run typecheck && npm test     # 完成判据：两者零错（别写死数量，以输出为准）
npm run e2e && npm run e2e:real   # 前端：mock API 套件 + 真 Worker/真 D1 套件（本地，无需凭据）
npx wrangler deploy               # 同时构建 container/ 的 Docker 镜像（首次较慢）
```

- GitHub App 本地凭据在 `.dev.vars`（照 `.dev.vars.example` 填；PKCS#1 原样粘贴即可）。远端 secrets 用 `npx wrangler secret put`。
- **本机 Docker 镜像源（`docker.1ms.run`）缺 `node:22-slim` 的 manifest**（2026-12-02，已绕过）：容器基础镜像 2026-12-03 升到 `node:26-slim`（Active LTS），镜像源可正常拉取。若再遇 `failed to resolve source metadata`，先 `docker pull` 目标 tag；容器未改动时用 `npx wrangler deploy --containers-rollout none` 跳过构建。
- **本机 Docker 解析不了外网 DNS**（容器里 `Temporary failure resolving 'deb.debian.org'`，镜像构建的 `apt-get` 必失败）。部署时加 `WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST=1`，让 `docker build --network host` 借用宿主的 `127.0.0.1` 解析器。
- 部署后立刻触发的 run 会踩**旧版本**（Workflow 实例在创建时钉住版本）：等 ~1 分钟再触发，或直接重触发一次。

## 真仓验证（e2e 仪式）

推送一个带随机标记的 `.imgbotconfig` 变更即触发 run（**空 diff 提交会被正确过滤**，这是幂等设计，不是 bug）：

```bash
node scripts/trigger-real.mjs --dry-run   # 只读预览：将写入的 commit 与配置内容
node scripts/trigger-real.mjs             # 真提交（默认测试仓 AlanVane/org-notes）
```

webhook 侧混沌（重复投递 / 伪造签名，会触发真实 run）：

```bash
node scripts/chaos-webhook.mjs   # CHAOS_REPO / CHAOS_INSTALLATION_ID 可覆盖目标
```

| 观察点                        | 命令                                                                                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| run 终态                      | `wrangler d1 execute image-bot-db --remote --command "SELECT state, images_optimized, pr_number, error FROM runs ORDER BY created_at DESC LIMIT 1"`   |
| 步级输出（跳过原因/优化明细） | `wrangler workflows instances describe optimize-run <run_id>`（JSON 为转义串，grep 用 `reason[^,}]*` 之类宽容模式）                                   |
| 文案/徽章                     | PR body 与 commit 的 `verification` 字段（REST 提交无徽章属正常——见 §4.3，徽章走 GraphQL 通道）                                                       |
| 单次 run 全时间线             | `curl -s -H "Authorization: Bearer $(cat ~/.config/imgbot/ops-token)" https://imgbot.alanpally.com/ops/run/<run_id>`（run + events + pulls 一次拿全） |
| 最近失败 / 跳过               | `curl -s -H "Authorization: Bearer $(cat ~/.config/imgbot/ops-token)" "https://imgbot.alanpally.com/ops/recent?state=failed&limit=50"`              |
| 某仓全貌（runs/PR/reason）    | `curl -s -H "Authorization: Bearer $(cat ~/.config/imgbot/ops-token)" "https://imgbot.alanpally.com/ops/repo/<owner>/<repo>?days=30"`                 |
| 某 PR 对应哪些 run            | `curl -s -H "Authorization: Bearer $(cat ~/.config/imgbot/ops-token)" https://imgbot.alanpally.com/ops/pr/<owner>/<repo>/<number>`                     |
| 30 天业务趋势                 | `curl -s -H "Authorization: Bearer $(cat ~/.config/imgbot/ops-token)" "https://imgbot.alanpally.com/ops/metrics?days=30"`                              |
| 卡死 / DLQ / 最近 run         | `curl -s -H "Authorization: Bearer $(cat ~/.config/imgbot/ops-token)" https://imgbot.alanpally.com/ops/health`                                        |
| 容器调用（tool / Node 版本）  | Grafana LogQL `{service_name="image-bot-cf"} \| json \| event = "optimize.container_ran"`；归档里同样按 `event` 过滤。容器 stdout 只有面板 7 天，无 Logpush 数据集 |
| GitHub 配额余量               | Grafana LogQL `{service_name="image-bot-cf"} \| json \| event = "github.rate_limit_low"`（remaining < 10%，带 limit/remaining/reset_at）                                      |

**清理仪式（2026-12-02 踩过，代价是 20 个 PR）**

- **恢复被 scoped 的 `.imgbotconfig` 的那次 push 本身会触发一次 run**。如果当时缓存已被清空、
  配置又恢复成全量范围，就会跑全仓、开一堆 PR（实测 `pictures` 一口气开了 #487–506 共 20 个）。
  正确顺序：**先把 `repos.enabled = 0`**（或先还原 `image_cache`）→ 再推恢复提交 → 最后按需重新启用。
- 收尾别只删分支：`pulls` 里对应的行也要一起收（`UPDATE pulls SET state='closed' … WHERE state='open'`），
  否则要等下一轮 30 分钟巡检才对齐；`image_cache` 里为该仓新写入的行也要删。
- 用 `ignoredFiles` 缩范围时，**缩的是"扫什么"，不是"跑不跑"**：任何 push 都会产出一个完整 run。
- digest issue（D21）在**异常项出现时会自动重开**：收尾要一并关闭，并复位
  `repos.report_issue_state` / `report_fingerprint`（注意列名是 `report_fingerprint`）。
- `.imgbotconfig` 的 `ignoredFiles` 是**原始正则**（`new RegExp`），可以用负向前瞻
  `^(?!dir/(A|B))` 把真仓验收精确收窄到几个文件——2026-12-03 用它把 pictures 的
  验收压到 2 张图、约 2 分钟，避免又跑一轮全仓 20 个 PR。
- 仓库已开启 **Automatically delete head branches**（2026-12-02）：合并 PR 后不再积累 `imgbot*`/feature 分支；
  之前积下的 36 条已清空。
- **Merged savings 按 PR 记账**：`pulls.bytes_before/bytes_after` 由开/更新 PR 时写入；
  历史行用 `npm run backfill:merged-savings` 回填（默认 dry-run）。仪表盘 `Merged` 只统计
  `state='merged'` 且有统计的行，未回填的旧行不计入；卡片下方同时显示 merged/(merged+closed) 接受率。
- **codec 修好后要清负缓存**：`node scripts/purge-negative-cache.mjs --repo <owner/repo>`
  （默认 dry-run，`--apply` 才删）。下一轮会重新尝试这些图，大仓可能开出一波 PR；
  收尾前先把 `repos.enabled = 0`。脚本只删 `result_hash IS NULL`，不碰正向产物。

## 硬护栏

- **git**：提交走 `feat/*` 分支（main 禁直提）；推送禁 master/main——wiki 仓初始化例外，由用户手动执行。
- **契约**：任何优化产物必须"严格变小 + 再解码通过"才替换（`dispatch.ts` 统一裁决）；codec 只产候选。
- **二进制写入 git**：走 GraphQL `createCommitOnBranch`（base64 contents）或 blobs 端点；`createTree` 内联 content 只适合文本。

## 坑（每条都踩过）

### workerd 运行时

- wasm 只能**构建期 import** 成 `WebAssembly.Module` 注入；运行时 `WebAssembly.compile`/`instantiate(bytes)` 全被禁。
- 调用原生 `fetch` 用**裸调用或箭头包装**——成员调用（`this.fetchImpl(...)`）触发 WebIDL `Illegal invocation`。
- 内存墙 128MB：>8MP/15MB 图在 `dispatch` 守卫处路由 `optimizeViaContainer`（容器通道）。
- `DurableObject` 从 `cloudflare:workers` 继承；解码中间产物用 `ImageDataLike`（workers-types 无 DOM 的 `ImageData`）。

### GitHub API

- 仓库资源用 **installation token**；App JWT 只够 `/app/*` 系端点。例外：`GET /repos/{o}/{r}/installation`（查 installation 归属）是 **App 视角**端点，只认 JWT/安装 token——用户 token 会被拒（2026-11-17 仪表盘真仓踩坑）；"这个用户能否看到该仓"用用户 token 查 `GET /repos/{o}/{r}`，两个主体各查各的。
- PR/ref API 只认**裸分支名**（`imgbot`），`refs/heads/imgbot` / `heads/imgbot` 直接打过去是 422。
  客户端已经两道归一化（`normalizeRef` 处理 refs 创建，`createPull` / `findOpenPullByHead` 剥前缀），
  所以**内部调用**可以传 `heads/x`；一次性脚本直接打 API 时必须自己剥。
- **force-push 让 PR 瞬间变空会触发 GitHub 自动关闭**——commit 走暂存分支中转（D5）：commit 落
  `heads/imgbot-staging-<runId>`（**按 run 唯一**，2026-11-17 修掉并发 run 互踩；commit 步用完即删），
  再一次性 force 落 `imgbot`。
- **REST Git Data API 不服务 `.wiki` 仓**（判别实验见 DESIGN §11）——wiki 走 `wiki-git.ts`（isomorphic-git，需 `nodejs_compat`）。
- **大请求体会被 401**：`POST /git/blobs` 的 JSON 载荷 8MB 正常、约 14MB 起返回
  `Bad credentials`（与 token、`Expect`、HTTP 版本都无关）。所以 >20MB 的二进制进不了仓，
  2026-12-03 验证 `product_too_large` 时就卡在这里。
- GitHub App 的 webhook 里 `installation`/`installation_repositories` 无订阅选项（自动投递）；Recent Deliveries 不显示 = webhook 未激活。

### 可观测性（DESIGN §15，每条都踩过）

- **Logpush 有第二道闸**：只建 job 不投递，Worker 配置里必须有 `"logpush": true`（面板等价物
  Settings → Observability → Enable）。缺它时 job 仍是 `enabled: true`、`last_complete: null`、
  `last_error: null`，**不报错**。
- **`last_complete` 不能当健康信号**：投递成功后它可能长期为 `null`；判活看 R2 里有没有当日对象。
- **OTLP destination 的 `authorization` 读取恒为 `null`**（脱敏），不代表没配；判错只看 `jobStatus.last_error`。
- **容器 stdout 没有 Logpush 数据集**（Containers FAQ 说可以导出，账号级数据集清单里没有）。
  能查的是镜像进 Worker 日志的 `optimize.container_ran`（`tool` / `runtime` / `input_mb` / `output_mb`）。
- **卡死 run 自愈**：`*/30` 的 `reapStaleRuns` 对 `running` >2h 标 `failed` +
  `error='stale_lock_reaped'`，再调 `RepoLock.finish`。DO 的 60min alarm 只放锁，不收 D1 行；
  观测事件 `health.stale_run_reaped`，失败是 `health.stale_reap_failed` / `health.stale_reap_finish_failed`。
- **`run_events` 的 `decision` 必须在 `step.do` 回调内 flush**：回调与编排层不在同一 isolate，
  留到 `runPhase.finally` 会整批丢失（2026-12-03 真仓：1153 张图、0 行 decision）。
- **Grafana 邮件告警**：email contact point 只能发给**组织成员**，邀请必须在
  `grafana.com/orgs/<org>/members`（stack 内会报 `Cannot invite external user when login is disabled`）；
  新 App Platform 的 `receivers/…/test` 端点对 email 集成报 `unknown integration type`，
  自检只能建一条 `vector(1)` 临时规则等它 firing。

### cf CLI

- `cf logpush account-jobs create` 有 `--kind` 默认值校验 bug，任何 dataset 都建不了 job（2026-12 版）；
  只能在面板建。
- `cf r2 objects delete` 在非交互环境下需要 `--force`，否则直接 abort。
- `cf r2 objects list --per-page` 单页实际上限 1000。

### 编码器选型（详见 DESIGN §6）

- PNG 有损用 gifenc `quantize`（MIT）；`wasm-image-optimization` 的 PNG quality 是 no-op（实测）。
- GIF 用 omggif+gifenc（纯 JS）；gifsicle 是 GPL-2，只出现在容器进程里。
- 已知与原版 gifsicle/mozjpeg 的压缩率数字差：契约不变，数字不锚定（§9-R6）。
