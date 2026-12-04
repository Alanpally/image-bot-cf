# 待办与当前状态

> **最后核对：2026-12-03（UTC）**。依据：线上部署列表、远程 D1 查询、GitHub API 只读查询。
> 维护方式：每次核对更新本文件与上面的日期；做完的条目直接删掉（历史在 git 与 `DESIGN.md`）。
> 表里的行数、版本号都是快照 —— 复核用文末的命令重新取值。

## 0. 当前基线（核对用）

| 项                     | 值                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| 线上版本               | `1c5987d3`（代码 = `3dd767c`，PR #78 已合并；其后 main 只有文档改动） |
| 单测                   | `npm test` → 48 files / **776 tests** 全绿 |
| `/healthz`             | 200                                                                                           |
| R2 `image-bot-staging` | 规则：multipart abort 7d + `staging-expire-1d`                                                |
| 可观测性               | Logpush→R2 与 OTLP→Grafana 均持续投递；`run_events` 485 行（90 天）；`/ops/*` 查询（run/health/recent/repo/pr/metrics）与每日 `metrics.daily` 已上线；Grafana 10 条邮件规则（stuck/DLQ/phase/cron/webhook/persist/omitted/decode/pr_burst/rate_limit）与 CF Issues 在位 |
| `sessions`             | 2 行，均带 refresh token（AES-GCM `v1:`）                                                     |
| 测试仓                 | `org-notes` enabled=1、`wallpapers` enabled=1、`pictures` enabled=0、`image-bot-cf` enabled=0 |
| 残留                   | 0 个 open PR、0 个 open `pulls` 行、0 条 `dead_letters`、`image_cache` 506 行 |

## A. 挂在外面的 / 需要外部动作

1. **Marketplace 上架**
   - 状态：`marketplaceListing(slug:"image-bot-cf")` → `isDraft=false`、`isPublic=false`（审核中，公开页 404）。
   - 下一步：等 GitHub 审核；文案正本在 `docs/marketplace-listing.md`，用 `npm run verify:listing` 核对线上三段是否漂移。
2. **付费档加回**（当前只有 `Open source` 免费档，`BILLING_MODE=off`）
   - 前置条件（DESIGN §P3）：
     - ≥100 installations（现 1–2）；
     - verified publisher；
     - `BILLING_MODE=marketplace` 下的购买 / 升级 / 降级 / 取消端到端演练，含 `pending_change`
       （现在 `src/ingress/webhook.ts` 对 `pending_change` 不落库）；
     - 处理 `FREE_PRIVATE_CAP=0` 对现有免费私有仓用户的断崖（白名单或过渡期）；
     - 重新上架后按新 `plan_id` 重填 `PLAN_PRIVATE_CAPS`（现仅 `{"15312":0}`）。
3. **私有仓能力**（与上一条绑定）
   - 计费关闭时走 `QUOTA_PRIVATE_REPOS`（现为 `0` = 不允许启用私有仓）；
   - 计费开启后由 Marketplace 计划决定（`effectivePrivateCap`）。

## B. 已知产品限制（已登记，不是 bug，未排期）

| 限制                                              | 影响                                                                                           | 出处                    |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------- |
| 单次扫树只看树序前 **2000** 张                    | 第 2001 张之后**不会**在后续轮次被处理（除非 `ignoredFiles` 缩窄、前面的文件消失或做 P2 分页） | D12 ②、README、`/docs/` |
| 仪表盘「节省量」= 所有 run 的 `before−after` 累计 | 已关闭未合并的 PR 也计入、重压会再计一次；文案已改为 **Proposed**                              | D13 ②                   |
| `installations` 存量不回填                        | 现有安装的行会在下次安装事件补上；当前线上 1 行                                                | §7.1                    |
| 每日 schedule 全仓巡检                            | 低频、留观（30 分钟巡检已改为只扫 D1 有史仓）                                                  | D12 ④                   |
| CF 面板日志保留 **7 天**、Grafana 免费档 **14 天** | 超过窗口只能查 D1（`runs` 365 天、`run_events` 90 天）或翻 R2 归档 | §15.4 |
| Workflow **step 不是 trace span**                  | step 时间线与重试次数仍只能 `wrangler workflows instances describe`（31 天） | §15.8 |
| Workers traces 是 **open beta**                    | span 名/属性名不作契约；出问题删 `observability.traces` 重新部署即回退 | §9-R11 |

## C. 已评估、**明确不做**（含理由，避免反复讨论）

1. **installation token 的 DO/KV 版缓存（P2）**
   - 实测（`pictures`，17 步、3 分片）**一个 run 只取 1 次 token**：步骤共享 isolate，isolate 内 Map 已等价于按 run 缓存。
   - P2 只剩跨 run 复用（1 次/run → 1 次/小时/installation），50 run/天约省 26 次调用/天。
   - 观测点已加：`auth: installation token fetch (cache cold|expiring|no-cache) installation=<id>`；
     重新评估的唯一信号是"一个 run 出现多于一行 miss"。
2. **`e2e:real` 补 `skipped_schedule` / 冷却 429**
   - 真实 lane 里 run 完成时机不可控，断言易 flaky；两条路径都已有单测 + 真仓人工验收。
3. **web 合并事件即时回写 PR 状态**
   - 30 分钟巡检（D23）已能收敛；解析 merge/squash 文案里的 `#N` 只会给热路径加一个失败面。
4. **PNG 低色深/通道数折扣**
   - 已实测（§14.26）：折扣收益只在 1-bit，且真仓复测未出现"通道被低估"的 OOM，维持 36 B/px。

## D. 可选的小事（做不做都行）

1. **把本仓自己重新打开**（`Alanpally/image-bot-cf` 现 `enabled=0`）
   - 前提已具备：根目录 `.imgbotconfig` 排除 `bench/**` 与 `tests/fixtures/**`；
   - 收益：`public/` 里的图会被持续优化；风险：会开始在本仓开 PR。
2. **`scripts/installations.mjs` 加 `--backfill`**
   - 读 `/app/installations` → UPSERT 远程 D1，把存量 installation 补齐。
3. **线上核对脚本纳入月度清单**
   - `npm run verify:sessions`（会话密文真行断言）与 `npm run verify:listing`（listing 文案对账）都要求
     `gh`/`wrangler` 登录态，没进 CI，适合挂人工月检。
5. **Sentry 窄口径接入（2026-12-03 评估后暂缓）**
   - 评估依据（R2 归档，窗口 2026-12-02 → 12-03，约 1.5 天）：395 条 invocation 记录、
     **0 个未捕获异常**、1 条 error 级日志，且那条是部署时容器版本滚动导致的退出
     （`Runtime signalled the container to exit due to a new version rollout`），不是故障。
   - 结论：Sentry 现在没有可接的东西；它覆盖的是异常堆栈与分组，覆盖不了 `run_events`
     的裁决语义（§15.3）与 90 天业务时间线——那部分不能换（ADR-0002）。
   - **触发条件（任一满足再做）**：① CF Issues 出现无法用 `err.name/message/stack(前 4 行)`
     定位的异常；② 一个月内未捕获异常 ≥5 次；③ 确实需要 Worker → Queue → DO → Workflow 的
     span 树（目前靠 `phase.*` 日志 + `run_events` 已够）。
   - 届时形态：`@sentry/cloudflare` 只捕获未捕获异常与显式上报，`run_id` 作 tag；
     不动日志、不动 `run_events`、不接 trace。
   - 另：归档 2026-12-02 才开始写，攒满 30 天后应复核一次再下结论。

4. **30 天保留策略的首次真观察**
   - `deliveries` 最老 2026-11-16（16 天），还没到窗口；满 30 天后可查 `MIN(received_at)` 是否前移。

## D2. 已闭环（2026-12-03，留档说明做法）

- **容器日志的查询路径**：容器 stdout 没有 Logpush 数据集可导出（FAQ 的说法与数据集清单不符），
  所以把容器侧事实镜像进 Worker 日志：`optimize.container_ran` 带 `tool` / `runtime` / `input_mb` / `output_mb`，
  与其它日志同链路。原始 stdout 只在面板 containers 数据集保留 7 天。
- **`/ops/health` 活体验证**（2026-12-03）：注入一条 `state='running'`、`created_at` 40 分钟前的
  run → `stuck[]` 命中 → 删除。判定口径（30 分钟窗口）在线上成立。
- **`not_smaller` 的 decision 落库**（2026-12-03）：推一张已用 `jpegtran -optimize` 压到极限的 JPEG
  → `run_events` 出现 1 条 `decision`，`reason='not_smaller'`。与 `too_large` 一起构成两类 skip 证据。
- **日志体积/成本**（2026-12-03，当日 99 个归档对象）：总计约 50 KB，单批最大 4.8 KB，36 个对象
- **Merged savings 记账**（2026-12-04）：`pulls` 加 `bytes_before/bytes_after/images`，
  开/更新 PR 按片写入；历史 merged 行由 `npm run backfill:merged-savings` 回填；
  仪表盘 Merged 卡片同时显示 merged/(merged+closed) 接受率。
- **GitHub 配额余量预警**（2026-12-04）：`githubRequest` 在 `remaining / limit <= 10%` 时发
  `github.rate_limit_low`（每 isolate 每分钟最多一条），Grafana 规则在 `imgbot-health`。
- **卡死 run 自愈**（2026-12-04）：`*/30` 对 `running` >2h 标 `failed` +
  `error='stale_lock_reaped'` 并调 `RepoLock.finish`；DO 60min alarm 仍只放锁。
  测试 `tests/stale-runs.test.ts` 覆盖只收旧行、并发收尾、finish 失败降级。
  只有 cron 的几条记录。按此外推月增量约 1–2 MB，R2 365 天与 Grafana 免费档都远未触及。

## E. 复核用的只读命令

```bash
# 线上版本 / 健康
npx wrangler deployments list | tail -6
curl -s -o /dev/null -w "%{http_code}\n" https://imgbot.alanpally.com/healthz

# D1 概览
npx wrangler d1 execute image-bot-db --remote --json --command \
  "SELECT state, COUNT(*) n FROM runs GROUP BY state ORDER BY n DESC"
npx wrangler d1 execute image-bot-db --remote --json --command \
  "SELECT state, COUNT(*) n FROM pulls GROUP BY state"

# 测试仓干净度
for r in AlanVane/org-notes Alanpally/wallpapers AlanVane/pictures; do
  gh pr list --repo $r --state open --json number --jq 'length'
  gh api repos/$r/branches --jq '[.[].name]|join(",")'
done

# listing 状态与文案
gh api graphql -f query='query { marketplaceListing(slug:"image-bot-cf") { isDraft isPublic } }'
npm run verify:listing
```

# 可观测性（DESIGN §15）
cf logpush account-jobs list | jq -r '.[] | [.dataset,.last_complete,.last_error] | @tsv'
cf o11y destinations list | jq -r '.[] | [.slug,.configuration.jobStatus.last_complete,.configuration.jobStatus.last_error] | @tsv'
cf r2 objects list --bucket-name image-bot-logs --prefix logs/workers/$(date -u +%Y%m%d) --per-page 5
