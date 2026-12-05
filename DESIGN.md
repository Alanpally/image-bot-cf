# image-bot-cf — 将 Imgbot 重建于 Cloudflare 的设计文档

- 状态：草案 v0.1（2026-11-16），待评审
- 目标：在 Cloudflare 基础设施上复刻 [imgbot/Imgbot](https://github.com/imgbot/Imgbot) 的**全部功能与使用体验**（GitHub App → 自动优化图片 → 开 PR）
- 依据：对 imgbot/Imgbot 源码的逐目录调研 + Cloudflare 官方限额文档 + 本地 WASM 编解码基准（`bench/bench.mjs`，随仓库保留可复现）
- 项目名/目录名：`image-bot-cf`

---

## 1. 目标、范围与验收标准

### 1.1 功能对等清单（P1–P3 完成 = 对等）

- [x] GitHub App 安装到 repo/org 后，对每个选中仓库自动开一个优化 PR
- [x] push 到默认分支且触碰图片或 `.imgbotconfig` 时自动重跑
- [x] 单一长驻 `imgbot` 分支；重复运行**原地更新 PR**（不新开）
- [x] 格式支持：`.png .jpg .jpeg .gif .svg`（大小写不敏感）；`.webp` **明确不支持**（§6.5）
- [x] 默认无损；`aggressiveCompression: true` 切有损（JPEG / GIF / PNG 均已通；PNG 走 gifenc 256/128 色量化，见 §6.1）
- [x] commit message / PR body / 分支名 / PR 标题**逐字复刻**（§2.2）
- [x] `minKBReduced` 阈值（默认 10，≤0 表示无阈值）
- [x] `.imgbotconfig` 全字段：`schedule` / `ignoredFiles` / `aggressiveCompression` / `compressWiki` / `minKBReduced` / `prTitle` / `prBody`
- [x] 合并 PR（merge 或 squash，≤2 commits）后删除对应分支：由下一轮 run 的分片对账完成（D18 P3；事件的 commit message 分不出是哪一片）
- [x] 人类 push 到 `imgbot` 分支 → 中止运行（"branch has been modified by the user"）
- [x] 人类改坏 `imgbot` 分支后卡死 → 定时巡检恢复 PR（原版 30 分钟毒队列巡检）
- [x] `schedule: daily|weekly|monthly` 定期重优化
- [x] `compressWiki: true` 时同时优化 `<repo>.wiki`
- [x] 人工触发入口（原版仪表盘 "Request new optimization"）→ P3 仪表盘（2026-11-17 落地，`public/` + `src/dashboard/`）
- [x] PR 里能看到逐文件降幅表 + 总降幅（≥5% 才显示百分比）

### 1.2 故意偏差登记（与原版不同，均为主动决策）

| #   | 偏差                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 理由                                                                                                                                                                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | webhook 增加 HMAC 签名校验（原版不验签）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 安全基线，行为只增不减                                                                                                                                                   |
| D2  | `prTitle`/`prBody` 不设付费墙，全员可用                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 无 Marketplace 计费层（P3 前）                                                                                                                                           |
| D3  | 计费/Marketplace/私有仓配额整体延后到 P3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 复刻体验 ≠ 复刻商业层                                                                                                                                                    |
| D4  | 不整库 clone，走 Git Data API 读写                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 等价输出，去掉 LibGit2Sharp/容器依赖                                                                                                                                     |
| D5  | `imgbot` 分支每轮重建为 base + 单 commit（**暂存分支中转**：commit 先落 `imgbot-staging-<runId>`（按 run 唯一，2026-11-17 P1 修复并发互踩）再一次性 force 落到 `imgbot`；2026-11-17 三易其稿）                                                                                                                                                                                                                                                                                                                                                                       | 可合并性同原版 rebase 效果；force 目标非空故 PR 只更新不被关闭（实测教训：直落 base 的瞬时空 PR 会被 GitHub **自动关闭**）；PR 文件集由 §7.3 内容重放保证不缩水          |
| D6  | commit 作者身份换为本 App 的 bot 身份（`{app-slug}[bot]`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 复用 ImgBotApp 身份既不可能也不合规                                                                                                                                      |
| D7  | PR body 页脚链接指向本项目                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 品牌归属                                                                                                                                                                 |
| D8  | 调度门限用 D1 运行史判断（原版扫 git 历史找 bot commit）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | API 路线下查历史昂贵，D1 更快且等价                                                                                                                                      |
| D9  | P3 仪表盘视觉为全新设计；**操作语义与原版 `Web/` 对齐**，按钮/弹窗/状态文案沿用原版逐字（"Request new optimization"、"Settings for …" 等），登录页营销文案与统计面板为新写（原版无统计页）；"Documentation" 链接引用原版 imgbot.net/docs（`.imgbotconfig` 语义兼容）                                                                                                                                                                                                                                                                                                 | 原版 Bootstrap+Vue 观感过时；UX 对等 = 操作对等，逐字契约（§2.2）只覆盖 PR/commit 模板                                                                                   |
| D10 | 多租户配额 = **每 installation 每 UTC 日 run 上限**（`QUOTA_DAILY_RUNS`，默认 0=不限）；在 `RepoLock.submit` 唯一入口漏斗收口；**计数排除在 `load-config` 就收尾的空跑**（`skipped_disabled` / `skipped_schedule`，2026-12-01 起，见 D22）；私有仓档位/Metered 计费随 Marketplace 层引入（维持 D3）                                                                                                                                                                                                                                                                                                                                                                               | 无计费层时的成本护栏（oracle P2-7）；原版的 planId 私有仓配额属商业层，复刻体验 ≠ 复刻商业                                                                               |
| D11 | P0 加固三件套（2026-11-18）：① 安全响应头（CSP/scripts 严格 + frame-ancestors、nosniff、Referrer/Permissions-Policy，`src/security.ts` + `public/_headers` 双覆盖）+ 状态变更 POST 的 Origin 校验 + `PUBLIC_BASE_URL` 钉死 OAuth redirect_uri；② user token 过期 = 401 删会话强制重登；refresh 轮换当天即由 **D15** 补完（`requireUser` 单点，剩余 ≤5min 换新、失败删行），App 侧已开启过期 token（线上 `sessions` 行带 `refresh_token`）；③ retention：sessions 过期即删 / deliveries 30d / runs 365d / **pulls 365d（仅 closed|merged；open 行保留）** / image_cache 180d / dead_letters 90d，DLQ 落 D1 告警                                                                                                                                     | oracle P3-13/P3-15/P2-11；Safe Browsing 误判后加固有洗白价值；401 重登是最低成本方案；refresh 轮换没等 App 侧确认就先按代码写好（D15），2026-12-01 复核线上两行 session 均有 `refresh_token`、`token_expires_at = created_at + 8h`，确认到期 token 已启用、该路径不是死代码                                                    |
| D12 | P1 护栏四件套（2026-11-18）：① 容器输入硬上限 ~~40MB~~ **24MB** 原始字节（2026-12-01 起裸字节传输，§14.25）+ sharp 并发/像素上限显式化；② 扫树截断写 `runs.error`（不失败）+ 截断树丢重放**显式失败**（`truncated_tree_lost_replays`，修掉静默回滚）；截断窗口是**固定的树序前 2000 张**，尾部**不会**在后续轮次自动补上（2026-12-02 核对并更正旧注释）；③ PR 载荷预算 ~~500 图/10MB~~ 每片 200 图（D19 的 `maxFilesPerPr`，夹 [50,500]）/ 20MB 原始字节（2026-11-30 起，§14.20），每轮 ≤20 片、余量延后（D18）；含重放，预检在读 blob 前超限 → `skipped_payload`（`runs.error = pr_payload_too_large: …`，**不计 failed**；2026-11-28 起）；④ 30 分钟巡检改扫 D1 有史仓（runs∪repos∪pulls，90d 窗），调用量 O(全仓)→O(有史仓)（实测口径 ~254→~5 次/轮）+ 分页截断告警 | oracle P2-8/P2-9/P2-12/P1-5；D5 单提交不变式排除分块提交，巨仓分批 PR 记为后续增强（方案见 §14）；每日 schedule 全仓巡检未动（低频，留观）                               |
| D13 | P2 三件套（2026-11-18）：① 自托管 `/docs/` 文档页（替换 imgbot.net/docs 外链——上游有"仅付费"等失实措辞；`.imgbotconfig` 全字段 + ignoredFiles 五例，prTitle/prBody 明示本构建免费）；② `listRepos` 聚合下沉 SQL（`ROW_NUMBER()` 最近 run + `GROUP BY` 节省量，语义与旧 JS 逐条对齐含负值不 clamp）。**口径（2026-12-02 明确并改文案）**：节省量 = **所有 run 的 `bytes_before − bytes_after` 累计**，即"提出来的降幅"；PR 是否合并**不参与**（已关闭未合并的 PR 也计入，重压过的图会再计一次）。前端文案因此用 `Size reduction proposed` / `Proposed savings` / `Proposed`，不再写 "saved"；③ Playwright 前端 e2e（18 例/5 spec，静态伺服 + mock API，CI 增 e2e 任务）                                                                                                                                                                                       | 原 D9 的外链尾巴就此闭环；e2e 用 mock 隔离后端（后端已有 447 单测）                                                                                                      |
| D14 | 自称层品牌改名 **ImageBot**（2026-11-18 用户决策）：登录页/仪表盘/文档页的自称与营销文案弃用原版名；契约层不动（`[ImgBot] Optimize images` 模板、`.imgbotconfig`、`imgbot` 分支、DCO 签名仍逐字对等）                                                                                                                                                                                                                                                                                                                                                                | 本项目是独立重建（GitHub App: Image-Bot-CF），顶原版名自称有误导/商标风险，也添品牌混淆信号（Safe Browsing 误判同源）                                                    |
| D15 | user-token 生命周期补完（2026-11-18）：refresh token 轮换（`requireUser` 单点收口，剩余 ≤5min 即换，失败删会话）+ AES-256-GCM 静态加密（`SESSION_ENCRYPTION_KEY` secret，`v1:` 前缀格式；明文/密文/无 key 兼容矩阵见 SECURITY.md）                                                                                                                                                                                                                                                                                                                                   | 补完 P0 只做的 401 强制重登（oracle P3-13 全量）+ P3-14；已知限并：并发刷新竞态窗口（单请求串行无影响）、legacy 明文行下次刷新时顺带升级                                 |
| D16 | 配额层（2026-11-18）：① `repos.enabled` 开关语义修复——run 启动即读 D1，显式禁用 → `skipped_disabled`/`repo_disabled`（不重试；**wiki 通道也不会被追加**——wiki run 由主 run 的 cleanup 按已读到的 `compressWiki` 派生，主 run 被跳过时配置根本没读，2026-12-01 核对代码后更正旧表述「不影响 wiki」）；② 私有仓启用软配额 `QUOTA_PRIVATE_REPOS`（0=不限），开关启用私有仓时按 GitHub 列表私有性 × D1 启动态计数（目标仓排除保证幂等），超限 429 `private_quota_exceeded`（原版限额措辞）                                                                                                                                                                                                                                       | 补上开关「善意谎言」的完整性缺口；**计费层为下一阶段**（套餐映射优先、env 作默认，D2 自托管免费不变）；run 级配额执行需 D1 存私有性（`is_private` 列）——留给计费层一并做 |
| D17 | 计费层（2026-11-18）：Marketplace 套餐驱动私有仓配额——五档对齐原版现价（OSS \$0/0、Agency \$79/3、Enterprise \$199/10、Gold \$399/25、Platinum \$799/100，价格为展示元数据；D2 不变：prTitle/prBody 免费）；`marketplace_purchase` webhook（**挂在 listing 页而非 App 设置**，官方文档定案）→ `marketplace_purchases` 表；`effectivePrivateCap` 解析链 = 套餐映射 > FREE_PRIVATE_CAP(0) > env（自托管）；run 级执行补齐 D16（`is_private` 列 + RunDescriptor.private 三处喂入）                                                                                      | 事件不重投（官方）→ 配额判错向免费档保守收敛，对账 API 留作后续；BILLING_MODE 缺省 off = 线上零变化，listing 上线后开启                                                  |
| D18 | 巨仓分批 PR（2026-11-28 决定）：单 PR 超过阈值（≤500 图且正文 ≤60k 字符）时拆成多个 PR（`imgbot`、`imgbot-2`…），每片仍 base + 单 commit；各片不要求同时合并，各自统计本片                                                                                                                                                                                                                                                                                                                                                                                           | 单 PR 受 65,536 字符正文上限约束（实测 800 行 @60 字符路径 = 78,969），提高上限覆盖不了长路径；上游只有单 PR，属可见偏差                                                 |
| D19 | `.imgbotconfig` 新增 `maxFilesPerPr`（2026-11-28）：单 PR 最多多少张图，默认 200，夹到 [50,500]；超出部分由 D18 的分片消化                                                                                                                                                                                                                                                                                                                                                                                                                                           | 上游没有该字段（上游固定单 PR）；不给用户这个旋钮，就只能拿一个全局常量赌所有仓库的 PR 长度                                                                              |
| D20 | PR body 追加「未优化」披露折叠段（2026-11-29 用户决策）：本轮跳过里**异常项**（`too_large`/`out_of_memory`/`decode_failed`/`unsupported`）逐条列出（上限 50 条且渲染 ≤4k 字符 + “+N more”），`not_smaller`/波次延后/扫描截断只给一行计数；无跳过时正文字节不变。实现为 magic tag `{skipped_details}`（默认模板已含，自定义 `prBody` 想展示需自己放）。commit message 不放：`parseStats` 遇未知行整段返回 null                                                                                                                                                        | 原版只列成功项 → 维护者看不到「为什么这张没动」，大图/内存墙会被误读成产品质量问题（§14.16）                                                                             |
| D21 | 每仓一条 **digest issue**（2026-11-29 用户决策；2026-12-01 补 `disabled` 状态——仓库关了 Issues 时 GitHub 回 410，记下后同一份异常项集合不再重试，集合变化才再试）：把「哪些图片没能优化」写到仓库 Issues 列表（异常项逐条、`not_smaller`/延后/截断只计数；结论没变不重写、清零自动关、复发重开）。App 新增 `Issues: read & write`                                                                                                                                                                                                                                                                                                                                                     | Check Run 挂在 commit 上，休眠仓（最近没有新 commit）等于不可见（§14.17）；issue 常驻且只在我们自己发起的 run 里写，是唯一覆盖「无 PR、无新 commit」的仓库内渠道         |
| D22 | `schedule` 覆盖所有自动触发（2026-12-01）：原版 `Schedule.ShouldOptimizeImages` 在 `CompressImages` 主流程判定，本重建最初只让每日 cron 过门，push 推图仍立刻开 PR。现改为 run 在 `load-config` 读到 `.imgbotconfig` 后判定，`trigger: manual` 绕开；门限基准沿用 D8 的 D1 运行史（排除本轮），终态 `skipped_schedule`（`runs.error = outside_schedule: <周期>`） | 文档（docs 页 “limits PRs to at most once a day/week/month”）与上游一致才算对等；判定放在 run 里是因为配置只在 `load-config` 才读得到，webhook 侧要为它多打两次 GitHub API；`skipped_schedule` 与 `skipped_disabled` 都不计入 `QUOTA_DAILY_RUNS`，否则 push 密集的仓库会用空跑吃掉当日预算 |
| D23 | `pulls.state` 对账（2026-12-01，2026-12-03 补 merged）：`pulls` 只有两处写入——开/更新 PR 置 open、**我们自己**关 PR 置 closed；用户在 GitHub 上 merge/close 没有回写，行会永远停在 open（实测线上 31 行 open，GitHub 三仓 open PR 均为 0）。30 分钟巡检对有 open 行的仓加一次 `GET /pulls?state=open` 做差集；差集里的每个 PR 再取一次 `GET /pulls/{n}`，按 `merged_at` 置 `merged` / `closed`，关闭时间优先用 GitHub 的 `merged_at`/`closed_at`。详情读取失败保留 open、下一轮重试；404 按 closed 收敛。**`merged` 自此有生产者**；线上历史行需用 `scripts/backfill-pull-states.mjs` 一次性回填。保留策略 `IN ('closed','merged')` 不再只是前瞻兜底 | 仪表盘 stats 里那些 PR 看起来一直开着；且 PR #54 的保留策略只裁 `closed\|merged`，这些行永远裁不掉（隐私声明写 open 的"开多久留多久"会退化成永久）。合并/关闭不分会让"实际被合并的节省"永远算不出来 |

> **D17 附注（2026-11-28）**：付费档已撤下（仅剩 `Open source` 免费档）；依据与加回前置条件见 §P3「已撤下全部付费档」。

---

## 2. 原版行为规范（UX 契约 = 验收基准）

### 2.1 分支 / PR / commit 行为

| 项             | 规范                                                                                           | 原版源码                            |
| -------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------- |
| 分支名         | `imgbot`；超过 `maxFilesPerPr` 时追加 `imgbot-2`、`imgbot-3`…（D18/§14，各片互不要求同时合并） | `Common/KnownGitHubs.cs`            |
| PR 标题        | `[ImgBot] Optimize images`（`prTitle` 可覆盖；原版限付费档，本构建免费——D2）                  | 同上                                |
| PR 开启条件    | 有优化结果 **且** 总节省 ≥ `minKBReduced`（KB）                                                | `Threshold.cs`                      |
| PR 更新        | 已存在 open PR → 按 head SHA 找到并**原地更新 body**                                           | `OpenPrFunction/PullRequest.cs`     |
| commit 标题    | `[ImgBot] Optimize images`                                                                     | `KnownGitHubs.CommitMessageTitle`   |
| commit 作者    | `ImgBotApp <ImgBotHelp@gmail.com>`（→ D6 换 bot 身份）                                         | `KnownGitHubs.cs`                   |
| commit 签名    | PGP 签名 → Verified 徽章（→ §4.3 决策）                                                        | `CommitSignature.cs`                |
| 合并检测       | 由**下一轮 run 的分片对账**删除「已合并 / 计划外」的 `imgbot*` 分支（D18 P3）；webhook **不再**解析 merge 事件直接删 ref（分片下 commit message 相同、squash 又拍平历史，盲删会误伤其它分片）。旧的事件式判定（原版 `IsDefaultWebMerge` 移植）2026-12-01 已删除，只留行为说明 | `WebHookFunction.IsDefaultWebMerge`（已不适用） |
| 分支被人类改动 | `imgbot` tip 作者 ≠ bot → 中止，不覆盖                                                         | `CompressImages.cs`                 |
| 卡死恢复       | 30 分钟定时器：有 `imgbot` 分支但无 open PR 且分支比上次 PR 新 → 重建 PR                       | `PrPoisonHandler`                   |
| 并发保护       | 每 installation 串行（`[Singleton("{InstallationId}")]`）                                      | `OpenPrFunction/OpenPr.cs`          |

### 2.2 文案模板（逐字，验收时 diff 对比）

**commit message**（结构来自 `CompressImagesFunction/CommitMessage.cs`，行格式来自 `CompressionResult.cs`）：

```
[ImgBot] Optimize images

*Total -- 1,234.56kb -> 987.65kb (20%)        ← 仅 >1 张图时出现
                                              ← `*Total` 行后恰好 1 个空行（已对拍上游 `CommitMessageTests`）
*img/logo.png -- 234.56kb -> 123.45kb (47.37%)
*docs/shot.jpg -- 1,000.00kb -> 864.20kb (13.58%)
                                              ← 按 PercentSaved 降序
Signed-off-by: ImgBotApp <ImgBotHelp@gmail.com>
```

行格式精确规则（`CompressionResult.ToString()`）：

```
{path(反斜杠→正斜杠)} -- {SizeBefore:N2}kb -> {SizeAfter:N2}kb ({PercentSaved:0.##}%)
```

- `N2` = 千分位 + 2 位小数；`0.##` = 最多 2 位小数、去尾零
- 单位是 **kb**（小写，KB = bytes/1024 的 double）
- `*Total` 行标题即 `*Total`（无路径）；`Parse()` 的回读正则：`\*?(.*) -- (.*)kb -> (.*)kb \((.*)%\)`
- 空行布局：标题后 1 空行；`*Total` 行（若有）后 1 空行；文件行块后 1 空行；`Signed-off-by` 收尾（末尾带换行）
- PR 明细表 Before/After 单元格**含 `kb` 后缀**（`Stats.ParseStats` 保留原文，如 `163.11kb`；已对拍上游 `PullRequestBodyTests`）

**PR body**（`OpenPrFunction/PullRequestBody.cs`，逐字模板）：

```markdown
## Beep boop. Your images are optimized!

Your image file size has been reduced by **20%** 🎉

<details>
<summary>
Details
</summary>

| File          | Before         | After        | Percent reduction |
| :------------ | :------------- | :----------- | :---------------- |
| img/logo.png  | 234.56kb       | 123.45kb     | 47.37%            |
| docs/shot.jpg | 1,000.00kb     | 864.20kb     | 13.58%            |
|               |                |              |                   |
| **Total :**   | **1,234.56kb** | **987.65kb** | **20.00%**        |

</details>

---

[📝 docs](https://imgbot.net/docs) | [:octocat: repo](https://github.com/imgbot/ImgBot) | [🙋🏾 issues](https://github.com/imgbot/ImgBot/issues) | [🏪 marketplace](https://github.com/marketplace/imgbot)

<i>~Imgbot - Part of [Optimole](https://optimole.com/) family</i>
```

精确规则（源自 `ReplacePrMagicTags`）：

- 比例行 = `Your image file size has been reduced ` + （当 `Math.Round(总Percent) >= 5` 时）`by **{Percent:N0}%** ` + `🎉`
  - 不足 5% ⇒ `Your image file size has been reduced 🎉`
- 明细表首行是**单图特例**（只一行、无 Total）；多图时**第 0 条统计是 Total**，逐行从第 1 条打起，末尾空行 + `| **Total :** | ...`（Percent 用 `N2`）
- 无统计时（异常兜底）body = `Beep boop. Optimizing your images is my life. https://imgbot.net/ for more information.`
- `prBody` 覆盖 + magic tags `{optimization_ratio}` `{optimization_details}`（D2：不设付费墙）
- **D20**：另有 `{skipped_details}` —— 本轮"没优化成"的折叠段（异常项逐条 + 计数）。默认模板已含；
  无跳过时替换为空串，正文与上游模板逐字一致。自定义 `prBody` 不写这个标签就不展示。
- **D21**：同样的内容另有一条**每仓 digest issue**（§14.17）——PR 是审阅现场，issue 是常驻状态；
  无 PR / 休眠仓只能靠后者被看见。
- **D24（可观测性）**：body 末尾追加一行 `<!-- imgbot-run: <run_id> -->`，Markdown 渲染不可见，
  **不改变可视内容**；`createPrBody` 不传 `runId` 时（如巡检重建）输出与上游逐字节一致。
- 页脚四链接 + Optimole 落款按 D7 换为本项目身份，**排版结构不变**。实测落点：
  `📝 docs` = `${PUBLIC_BASE_URL}/docs/`（D13 的自托管文档页，与仪表盘 "Documentation" 同址；
  未配 `PUBLIC_BASE_URL` 时回落本项目 README）；`repo` / `issues` = 本项目仓库；
  `marketplace` = App 安装页，配了 `MARKETPLACE_LISTING_URL` 才指向 listing；
  落款 `<i>~image-bot-cf</i>`（D14）。巡检重建 PR 时同一组选项喂给 `buildRecoveredPr`，
  不会把既有正文的 docs 链接改写回 README。

### 2.3 `.imgbotconfig` 语义（`Common/RepoConfiguration.cs`）

| 字段                    | 类型                           | 默认     | 语义                                                                                                                                                                                      |
| ----------------------- | ------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schedule`              | `"daily"\|"weekly"\|"monthly"` | 关       | 按周期**门限**：所有自动触发（push / installation / 定时）都受约束，手动触发绕开（门限口径 D8，覆盖面 D22）。未配置 = 图一到就开 PR                                                                                                                                                               |
| `ignoredFiles`          | string[]                       | `[]`     | 原版 `NormalizePattern` 语义（已对拍源码 + 上游 MSTest 向量）：`\`→`/`、`**`→`.*`、前导 `*` 补 `.`；**不转义正则元字符、子串匹配**；正则选项/大小写敏感性照抄原版。实现须逐行为等价（R8） |
| `aggressiveCompression` | bool                           | `false`  | `false` = 仅无损；`true` = 无损+有损                                                                                                                                                      |
| `compressWiki`          | bool                           | `false`  | 同时优化 `<repo>.wiki`，**直接 push 到 wiki 默认分支，不开 PR 无阈值门**（实测：REST Git Data API 不服务 wiki 仓，走 git 协议/isomorphic-git）                                            |
| `minKBReduced`          | int                            | `10`     | 总节省 < 阈值（KB）不开 PR；**≤0 = 无阈值（总是开）**                                                                                                                                     |
| `maxFilesPerPr`         | int                            | `200`    | 单个 PR 最多装多少张图（D19）；夹到 [50,500]，越界取最近边界、非数字回落 200。超出即拆成多个 PR（D18，§14）                                                                               |
| `prTitle`               | string                         | 内置标题 | 覆盖 PR 标题                                                                                                                                                                              |
| `prBody`                | string                         | 内置模板 | 覆盖 PR body（支持 magic tags）                                                                                                                                                           |
| 未知键                  | —                              | 忽略     | 向前兼容；`labels` 原版即存根，不做                                                                                                                                                       |

### 2.4 事件响应矩阵（`WebHook/WebHookFunction.cs` 对照 → 本设计）

| GitHub 事件                                  | 条件                                                           | 动作                                           |
| -------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------- |
| `installation` / `installation_repositories` | 新增 repo                                                      | 每 repo 入队**全量**优化 run                   |
| `push`                                       | 默认分支，diff 触碰图片扩展名或 `.imgbotconfig`                | 入队增量 run（`schedule` 窗口内 → `skipped_schedule`，D22） |
| `push`                                       | `imgbot` 分支，作者 = bot                                      | 入队 PR 创建/更新                              |
| `push`                                       | `imgbot` 分支，作者 = 人类                                     | run 中止，记 `aborted_by_human`                |
| `push`                                       | 默认分支，识别为 web 合并 `imgbot`（merge/squash，≤2 commits） | 删 `heads/imgbot`                              |
| `marketplace_purchase`                       | —                                                              | （P3）同步配额                                 |
| cron                                         | 每 30 分钟                                                     | 卡死 PR 巡检                                   |
| cron                                         | 每日                                                           | `schedule` 仓重跑（daily/weekly/monthly 门限） |

> 注：push payload 会截断 commit 列表，**文件集一律从 compare/tree API 推导**，不信任 payload（原版本地枚举文件，等价物是 tree 扫描）。

---

## 3. 总体架构

### 3.1 组件图

```
GitHub App webhook
   │  (HMAC 校验 · delivery 去重 · 202 快速应答)
   ▼
Worker: ingress ──► Queue: router
                       │  (仅描述符消息，≤128KB)
                       ▼
              Workflow: OptimizeRun（每仓一次运行）
                ① init-run          D1 记账
                ② load-config       读 .imgbotconfig
                ③ scan-tree         递归 tree + 忽略规则 + 哈希缓存比对
                ④ optimize-batch    逐块：取 blob→R2→WASM 优化→结果回 R2   ← cpu_ms 5min/步
                ⑤ commit            一次 POST /git/trees（内联全部 blob）
                ⑥ open-pr           创建/更新 PR（模板逐字复刻）
                ⑦ cleanup           R2 TTL 兜底 + run 终态
                       │
   ┌───────────────────┼──────────────────────┐
   ▼                   ▼                      ▼
Durable Object      D1                    R2
(per repo 锁+防抖)  (installations/        (blob 暂存,
                     runs/image_cache/      生命周期 TTL)
                     pulls/deliveries)
   │
   ▼
Cron: 卡死 PR 巡检 · schedule 重跑 ──► Pages(P3): 仪表盘
   │
   ▼（超限路由，P2+）
Containers(beta): sharp/image_optim 处理解码峰值 >96MB（8-bit ≈8MP）/≥15MB 大图 + GIF 1:1 兜底
```

### 3.2 服务映射表

| 原版（Azure）                                | 本设计（Cloudflare）                                  | 关键限额                                    |
| -------------------------------------------- | ----------------------------------------------------- | ------------------------------------------- |
| `WebHookFunction`                            | Worker `ingress`                                      | 128MB 内存；GitHub 要求 ~10s 内应答         |
| `RouterFunction` + 6 队列                    | Queue `router` + **Workflow**                         | 消息 128KB（只传描述符）；步进重试/状态持久 |
| `CompressImagesFunction`（600s/图、750s/仓） | Workflow 步 `optimize-batch`，`limits.cpu_ms: 300000` | 5min CPU/步，**墙钟不限**（强于原版）       |
| `InstallationTokenProvider`                  | WebCrypto RS256 + **isolate 内存** token 缓存（DO/KV 版**未实现**，见 §13.7-4） | token TTL 1h，提前 5min 轮换                |
| LibGit2Sharp clone/commit/push               | Git Data API（§4.2）                                  | 内容写入二级限速 80/min、500/hr             |
| `[Singleton(installationId)]`                | Durable Object `repo:{installation}/{repo}`           | 单线程天然串行                              |
| Azure Tables ×4                              | D1                                                    | 10GB/库；查询/次 1,000                      |
| `$TMP` 目录                                  | R2                                                    | 5TiB/对象，无出流量费                       |
| `PrPoisonHandler` / `DeleteBranchFunction`   | Cron + Workflow 步                                    | cron 墙钟 15min                             |
| `MarketplaceSyncFunction`                    | （P3）cron                                            | —                                           |
| `Web/` Vue 仪表盘                            | Pages + GitHub OAuth                                  | P3                                          |
| ImageMagick/mozjpeg/gifsicle/svgo 原生二进制 | WASM/JS 编解码（§6）                                  | 内存 128MB 是硬顶                           |

---

## 4. GitHub 集成层

### 4.1 认证

1. **App JWT（RS256）**：`crypto.subtle.importKey("pkcs8", der, {name:"RSASSA-PKCS1-v1_5", hash:"SHA-256"}, …)` → sign → base64url。claims：`iat=now-60`、`exp=now+600`、`iss=appId`。PEM 解析注意 `\n` 转义还原。GitHub 后台下载的 PEM 是 PKCS#1（`BEGIN RSA PRIVATE KEY`），`pemToPkcs8Der` 自动包成 PKCS#8；加密 PEM 明确不支持。
   - 或直接用 `universal-github-app-jwt` v2 / `@octokit/auth-app`（已验证可在 workerd 运行；token cache 传 DO/KV 实现）。
2. **installation token**：`POST /app/installations/{id}/access_tokens`，TTL 1h；提前 5min 轮换。**当前实现是 Workflow isolate 内的内存 `Map`（`MEMORY_TOKEN_CACHE`）**——同一 isolate 复用了就省一次，换 isolate 就得重取；原设计的「DO 内缓存」**尚未实现**（代码里留着 TODO，见 §13.7-4）。不落盘持久化。
3. **webhook HMAC**：对**原始字节**做 `HMAC-SHA256`（先 `arrayBuffer()` 再 parse，重序列化会毁摘要），`crypto.subtle.verify`；失败 401。
4. **去重**：`x-github-delivery` 入 `deliveries` 表（唯一索引），重复投递直接 202 丢弃。

### 4.2 仓库读写（替代 git clone）

读：

- `GET /repos/{o}/{r}/git/trees/{sha}?recursive=1` → 全量 `blob` 条目（注意 `truncated` 标志，超大仓退化为分目录递归）
- `GET /git/blobs/{sha}` + `Accept: application/vnd.github.raw` → 原始字节（>1MB 必须走此端点）

写路径（**R1 定案 = §4.3 方案 A**：GraphQL `createCommitOnBranch`，一次调用完成 blob 入库 + commit + 分支推进，**GitHub 自动 PGP 签名 → Verified 徽章**，实测二进制 base64 逐字节保真）：

1. 前置：`imgbot` 分支归位 base 头（`ensureRef` 首建 / `updateRef force`，D5）
2. `GraphQL createCommitOnBranch`（`fileChanges.additions: [{path, contents: base64}]`，`expectedHeadOid` = base 头）——`contents` 强制 Base64（文本/二进制同规）
3. `POST /pulls` 或 `PATCH /pulls/{n}`（原地更新 body）

> 历史注记：早期方案是 `createTree` 内联 content（二进制不安全）→ 逐图 `POST /git/blobs` + tree 引用（N+4 次写调用）；GraphQL 方案把这些全部收敛为 **1 次内容调用**。唯一残留风险是单请求体体积——2026-11-29 实测定性（§14.19）：GitHub 硬上限 **45MB payload**，31MB body（22MB 图）仍是 `verified: true`；而本机测到的 499 是**上行超过 ~10s** 被边缘掐断，与体积无关。

### 4.3 提交签名与 Verified 徽章（P1 决策门）

| 方案                                  | Verified                                      | 二进制大文件                                     | 成本/风险                | 结论                                  |
| ------------------------------------- | --------------------------------------------- | ------------------------------------------------ | ------------------------ | ------------------------------------- |
| A. GraphQL `createCommitOnBranch`     | 文档承诺 GitHub 自动签名（社区有个案未生效）  | `FileAddition.contents` 对二进制的支持**须实测** | 1 次调用一个 commit      | **首选，P1 第一周实测**               |
| B. REST tree/commit + openpgp.js 自签 | 复刻原版 PGP（注册公钥到 App 账号）           | 无限制                                           | openpgp.js 内存/耗时偏高 | A 不行时的保底                        |
| C. REST 不签名                        | 无徽章；"Require signed commits" 规则下会被拒 | 无限制                                           | 零成本                   | 仅当 A/B 都不可行（不满足"相同体验"） |

**定案（2026-11-17）：A**。真仓探针 + 真实流水线双重实测：`verified: true, reason: "valid"`（GitHub 亲签 PGP，committer=GitHub、author=`{app}[bot]`）；`FileAddition.contents` 强制 Base64、二进制逐字节保真（60KB PNG 实测）；文本与二进制同规。B 保留为备胎（openpgp.js + 密钥管理），C 否决。

> 2026-11-29 补（§14.19）：通道选择**不再是徽章代价的主要来源**。GraphQL 的产物上限从
> 自设的 10MB 抬到实测安全的 20MB（`GRAPHQL_PRODUCT_CEILING`），大图分片回到 GitHub 亲签
> 通道；REST 只留给 >20MB 的极端产物和 GraphQL 通道反复失败的兜底（fail-open）。
>
> **2026-11-30 再修正（§14.23）**：前半句已作废——产物 >20MB 的图不再走 REST，直接不交付
> （`product_too_large` + PR 披露 + 负向缓存）。REST 只剩 **GraphQL 通道 fail-open** 一个触发条件，
> R1「一律 Verified」不再有例外。

---

## 5. 编排与状态机

### 5.1 Run 状态机

```
queued → scanning → optimizing → committing → pr_open   ← 合并**不推进** run 状态
   │          │           │            │                 （分支/PR 记录由下一轮分片对账回收，D18 P3/D23）
   │          │           │            ├─(base 过期: 乱序/重投旧事件)→ skipped_guard(stale_base)
   │          │           │            ├─(PR 载荷 >500 图/20MB)→ skipped_payload → done
   │          │           │            └─(不足阈值)→ skipped_threshold → done
   │          │           └─(无优化结果)→ skipped_nochange → done
   │          └─(人类改过 imgbot)→ aborted_by_human
   └─(守卫失败: archived/empty/无权限)→ skipped_guard
任意态 ─(不可恢复错误)→ failed（进 DLQ + 巡检可见）
```

### 5.2 消息契约（Queue `router`，描述符模式）

```json
{
  "run_id": "01J…",
  "installation_id": 123456,
  "repo": "owner/name",
  "trigger": "installation | push | schedule | manual | recovery",
  "base_ref": "main",
  "base_sha": "abc…",
  "delivery_id": "uuid（可选，用于溯源）"
}
```

- 图片字节**永不进消息**（128KB 限制）；需要回放的原始 payload 存 R2 `payloads/{delivery_id}`。
- 重复投递幂等：`run_id` 在 D1 唯一，Workflow instance id = `run_id`，已存在即跳过。

### 5.3 Workflow `OptimizeRun` 步骤（步名确定性，勿用时间戳）

| 步                       | 内容                                                                                                                                                                                                                | 重试 | 超时                   | 注意                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ---------------------- | ------------------------------------------------------------------------------------- |
| `init-run`               | D1 建 run 行、DO 抢锁（抢不到→防抖合并进现有 run）                                                                                                                                                                  | 3    | 30s                    | 幂等：`run_id` 已存在则直接成功                                                       |
| `load-config`            | 取 `.imgbotconfig` blob 并解析（§2.3）                                                                                                                                                                              | 3    | 1min                   | 无文件 = 全默认                                                                       |
| `scan-tree`              | 递归 tree → 过滤扩展名/忽略规则 → 与 `image_cache` 比对 → 待优化清单                                                                                                                                                | 3    | 5min                   | 输出 R2 key 清单（**步返回 ≤1MiB**，大清单分页为多步）                                |
| `optimize-batch-{chunk}` | 每块 ≤10 图且 ≤8MB 源字节（§14.16）：取 blob→R2→按格式派发编解码→仅保留变小者→**结果入 R2（`.opt`）+ 记统计**（不再逐图建 blob，入库收敛到 commit 步）；整块失败 → `optimize-image-{i}-{j}` 单图兜底                | 2    | 10min，`cpu_ms:300000` | 并发=1；块内逐图 try/catch（只兜 JS 异常，OOM 靠步级隔离）；>96MB 峰值/15MB 路由 §6.3 |
| `commit`                 | 人类守卫（tip 非 bot → `aborted_by_human`）→ 暂存分支重建 commit（D5 终稿）→ **GraphQL `createCommitOnBranch`（GitHub 自动 PGP 签名，§4.3-A）**→ imgbot 一次性 force 落位；步首过 `minKBReduced` 阈值门（全量口径） | 3    | 5min                   | 失败重试需幂等（先查 ref 当前 sha 是否已是产物）                                      |
| `open-pr`                | 阈值判断 → 创建/更新 PR（模板 §2.2）→ D1 记 `pulls`                                                                                                                                                                 | 3    | 5min                   | 与 `commit` 同为幂等关键路径                                                          |
| `cleanup`                | R2 清暂存（TTL 双保险）、run 终态、释锁                                                                                                                                                                             | 3    | 1min                   | —                                                                                     |

> 块大小 10 图、每步 5min CPU：按实测 ~130ms/MP（有损 JPEG）/ ~50-300ms/MP（PNG），一块 ≈ 数秒 CPU，余量充足；巨仓 = 多块，墙钟不限。

### 5.4 Durable Object：`RepoLock`

- id：`repo:{installation_id}/{repo}`
- **唯一入口漏斗**：Queue 消费者不直接建 Workflow 实例，统一调 `submit(desc)`——锁空闲 → 建实例（`env.OPTIMIZE.create`）并持锁；锁占用 → 记为 pending（push 防抖：后来者覆盖，最多 1 份），返回 coalesced
- `finish(run_id)`：释放锁并启动 pending（若有）；`heartbeat(run_id)`：优化步内续租
- 租约 alarm（默认 60min）兜底僵死 run：只释放锁/转正 pending，**不写 `runs.state`**；
  D1 侧由 `*/30` 的 `reapStaleRuns` 在 2h 后标 `failed`（`stale_lock_reaped`）并调 `finish`，
  避免 `running` 永久残留。
- 实现要点：RPC 方法（勿用旧 `fetch` 模式）；一切状态落 DO storage，不用模块级变量；实例创建幂等（同 id 已存在按已启动处理）

---

## 6. 优化引擎

### 6.1 格式 × 模式 × codec

| 格式                                      | 无损（默认）                                                                                                           | 有损（aggressive）                                                  | 许可                | 实测/估算成本                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------- |
| `.svg`                                    | **svgo**（纯 JS，无 wasm）                                                                                             | 同（svgo multipass）                                                | MIT                 | 毫秒级，中位 ~42% 削减                                          |
| `.jpg/.jpeg`                              | mozjpeg `jpegtran -optimize -copy none` → **自建 wasm**（`tools/jpegtran-wasm`，IJG jpegsrc 10，§11-2 已闭环）         | `@jsquash/jpeg`（mozjpeg 编码器，q80）                              | IJG/BSD、Apache-2.0 | 有损 dec 12ms/MP + enc 117ms/MP ≈ **130ms/MP**（实测 3MP 样张） |
| `.png`                                    | **oxipng**（MIT，Rust→wasm，`@jsquash/oxipng`）+ chunk 剥离，双候选取小（2026-11-17 接入）                             | gifenc `quantize` 256/128 色两档 + `@jsquash/png` 编码取小（§9-R7） | MIT×2               | 无损 50–300ms/MP；有损 +量化 50–150ms/MP（渐变 −86.8%）         |
| `.gif`                                    | **omggif 解码 + gifenc 重编码**（纯 JS、MIT×2；保色调色板 → 像素无损；2026-11-17 定稿，取代 gifsicle-wasm/GPL-2 路线） | `quantize` 128 色量化 + 与无损候选取小                              | MIT×2               | 实测：注释型 783B→141B；aggressive −25%；400×400 ≈33ms          |
| 大图 解码峰值 >96MB（8-bit ≈8MP）或 ≥15MB | → §6.3 Containers                                                                                                      | 同                                                                  | —                   | —                                                               |

契约不变式（与原版一致）：**只有严格变小的文件才替换**；优化后所有非 SVG 图**解码验证**一次（原版用 ImageMagick reset 校验防损坏），校验失败即丢弃该文件结果。

实测记录（生成夹具 `shot.png` 52,810B——`scripts/gen-fixtures.mjs`，2026-11-17 起全部夹具为脚本生成）：chunk 剥离 52,810→50,892B，`@jsquash/png` 重编码 85,439B（更大，被弃），**oxipng 7,421B**（无损主力，§11-4/§11-7 已闭环）；JPEG 无损 = 段剥离 + Huffman 重优化（§11-2）双候选取小；CMYK/YCCK 图需保留 APP14（见 `src/optimize/jpeg.ts` 注释）。
PNG 有损（b 路线，2026-11-17 落地）：gifenc `quantize`（MIT）调色板量化 → jsquash 编码（lodepng 自动落索引色）。实测：65k 色渐变 314,781→**41,502B（−86.8%）**；透明槽保留；低色图无收益（契约兜底）。c/d 路线（容器 sharp palette）已并存于 §6.3 通道。

### 6.2 打包与运行约束（硬性）

1. **禁止运行时编译 wasm**：`WebAssembly.compile` / `compileStreaming` / `instantiate(bytes)` / `instantiateStreaming` 在 workerd 全部禁用 → 编解码器必须**构建期 import**（wrangler 打包为 `WebAssembly.Module`），`@jsquash` 用 `init(WebAssembly.Module)` 注入（绕开其默认 fetch 加载器）。全部 codec 合计 ~10MB，64MiB bundle 上限无压力。
2. **128MB 内存/隔离是真正的墙**（解码 RGBA 4B/px + 编码缓冲 ≈ 3× 峰值）：单图解码峰值 >96MB（8-bit ≈8MP）或 >15MB 直接走 §6.3 或跳过；`optimize-batch` 块内**并发=1**。
3. 单线程：无 Web Worker/threads，SIMD 可用（`@jsquash/webp` 用 simd 版）。

### 6.3 Containers 兜底（✅ 已落地，2026-11-17）

> 实测：3 张 >8MP 截图经容器 optipng 救回（−29.6% / −35.2% / −34.8%，PR#5）；
> 传输：`POST /optimize?path=…&aggressive=…` 直传**裸字节**（`application/octet-stream`），
> 产物同格式回传、工具名走 `x-imgbot-tool`（2026-12-01 由 base64/JSON 改为裸字节，见 §14.25）。
> 客户端必须 `startAndWaitForPorts()` 后再 fetch（否则冷启动 connection refused，实测教训）。

- 触发条件：估算解码峰值 >96MB（8-bit≈8MP、16-bit≈6MP，见 §14.21）或 文件 >15MB，或 GIF 有损（若 wasm 补丁未就绪）
- 形态：`@cloudflare/containers` 容器（standard-1 起：0.5 vCPU / 4GiB），内跑 sharp / image_optim / gifsicle 原生二进制；Worker 经 DO `getByName(run_id)` 调用，HTTP 传 R2 key（不传字节流经 DO）
- 生命周期注意：`sleepAfter` 以请求活动计时，长任务需 keepalive 触碰 storage；`startAndWaitForPorts()` 后再发请求
- 可运行样板：`ccbikai/cloudflare-worker-image`（Worker+Container 图像服务已上线：`wrangler.jsonc` containers 配置、`getRandom` 路由、`onError` 降级、两段式 Rust Dockerfile 可直接对照；注意其编码器是通用 `image` crate，属"处理"非"优化"，压缩器仍按 §6.1 选型）

### 6.4 完整性校验

- **内联候选**：每张优化结果（非 SVG）重新解码一次，失败 → 丢弃该结果（保持原文件）
- **容器产物**——**两层**校验（2026-12-01 核对后更正；早先那条记录把它写成了"容器侧空白"，
  与代码不符）：
  1. **容器内**（`container/server.mjs` 的 `verifyCandidate`）：严格变小 + 用 sharp 真解码一次
     （GIF 只看头/页数，`>50MP` 退化为元数据校验以免 RAW 展开爆内存）；不合格→回原字节 +
     `error:<原因>`。
  2. **Worker 侧**（`validateContainerOutput()`）：容器管不到"回程被截断/连接异常"这类情形，
     所以收到字节后再做一次不展开像素的**结构校验**：PNG = chunk 链 + 每段 CRC，
     JPEG = marker 链 + SOF/SOS/EOI。失败判 `decode_failed` 丢弃。GIF 在 Worker 侧不再校验
     （结构校验要逐帧 LZW 解码，帧缓冲正是要避开的开销），SVG 不进容器。
- 与原版一致的语义：宁可少优化，不可损坏
- P1 起就做（wasm 解码器已在包内，成本≈0）

### 6.5 WebP：明确不支持（决策，2026-11-28）

**结论**：`.webp` 不在支持格式内，而且不是"待办"，是**主动不做**。三层入口都拒绝它：
事件白名单（`src/ingress/events.ts` 的 `IMAGE_EXTENSIONS`）、Worker 分派（`src/optimize/dispatch.ts` 的
`detectFormat()` → `unsupported`）、容器兜底（`container/server.mjs` 的
`detectKind()`/`pickTool()` → `null`）。两条反向断言把语义钉住（用符号名而非行号——
行号会随代码移动而失效，2026-12-01 核对时三处旧行号已全部漂走）：
`tests/ingress.test.ts` 里 `isImagePath("a.webp") === false` 的用例、
`tests/oversize.test.ts` 里 `detectKind("a.webp") === null` 的用例。

**为什么**：项目对每种格式只有两类动作——剥元数据、重编码（无损/有损）。WebP 是"已经被优化过的
终点格式"，这两类动作在它身上都不成立——

| 手段                           | 在 WebP 上                 | 结果                                                                  |
| ------------------------------ | -------------------------- | --------------------------------------------------------------------- |
| 有损 WebP 解码 → 无损重编码    | 像素摊平成 RGBA 再无损装箱 | 体积**几乎必然变大**（解压即膨胀），被 §6.4 契约丢弃                  |
| 无损 WebP 无损重编码           | 已是 libwebp 最优产物      | 估算 0–3%（未实测），不值得单独一条 wasm 通道                         |
| 剥 RIFF 元数据（EXIF/ICC/XMP） | 唯一安全且常有收益的动作   | 估算 1–5%（未实测），网页图常为 0                                     |
| 有损重编码（libwebp qXX）      | 确实能显著变小             | 属用户自愿降质，只在 `aggressiveCompression` 下成立，不能当“优化”宣传 |

**若将来要做**（下面两条互不替代）：Worker 侧接 `@jsquash/webp`（Apache-2.0；enc/dec 各一枚
build-time `WebAssembly.Module`，§6.2 约束不变），另需 WebP 头解析（VP8/VP8L/VP8X）做 8MP 守卫；
或只给大图加容器通道 `sharp().webp()`（`container/server.mjs` 的 `detectKind`/`pickTool` 加 case）。
无论哪条，对外文案只能写 "metadata stripping only, gains are usually small"，**不得**写
"WebP supported"。

**明确不做**：PNG/JPEG → WebP 的格式转换。它要改扩展名与仓库内的引用路径，把"换字节的 PR"
变成"改代码的 PR"，也超出 §1.1 对等清单的语义（对等的是"同格式优化"，不是"换格式"）。

**复评触发条件**（满足任一再开）：① 真实安装仓里 `.webp` 占比显著；② 用户明确要求
aggressive 档压 WebP；③ 上游 Imgbot 支持 WebP（对等清单随之变）。

**文案口径**：README / `/docs/` / Marketplace listing / PR body 一律不出现 WebP。这一条比实现便宜得多，
也是 2026-11-28 那次文案修正的直接教训。

---

## 7. 存储模型

### 7.1 D1 schema

```sql
CREATE TABLE installations (
  installation_id INTEGER PRIMARY KEY,
  account_login   TEXT NOT NULL,         -- webhook 安装事件 UPSERT（2026-12-01 起；
  account_type    TEXT,                  --   此前无写入点，线上恒空 → private-quota 的 login 兜底失效）
  plan_id         INTEGER,               -- P3 前恒 NULL
  created_at      TEXT NOT NULL
);

CREATE TABLE repos (
  installation_id     INTEGER NOT NULL,
  name                TEXT NOT NULL,     -- owner/repo
  default_branch      TEXT,
  default_branch_override TEXT,          -- 原版 settings.DefaultBranchOverride
  enabled             INTEGER NOT NULL DEFAULT 1,
  last_run_at         TEXT,
  PRIMARY KEY (installation_id, name)
);

CREATE TABLE runs (
  run_id          TEXT PRIMARY KEY,      -- = Workflow instance id
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  trigger         TEXT NOT NULL,         -- installation|push|schedule|manual|recovery
  state           TEXT NOT NULL,         -- §5.1 状态机
  base_sha        TEXT,
  commit_sha      TEXT,
  pr_number       INTEGER,
  images_total    INTEGER,
  images_optimized INTEGER,
  bytes_before    INTEGER,
  bytes_after     INTEGER,
  min_kb_reduced  INTEGER,
  error           TEXT,
  created_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX idx_runs_repo ON runs(repo, created_at DESC);

CREATE TABLE image_cache (               -- 防重复优化的哈希缓存
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  path            TEXT NOT NULL,
  source_hash     TEXT NOT NULL,         -- 原 blob sha256
  result_hash     TEXT,
  source_size     INTEGER,
  result_size     INTEGER,
  optimized_at    TEXT,
  PRIMARY KEY (installation_id, repo, path, source_hash)
);

CREATE TABLE deliveries (                -- webhook 去重
  delivery_id TEXT PRIMARY KEY,
  event       TEXT,
  received_at TEXT NOT NULL
);

CREATE TABLE pulls (
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  pr_number       INTEGER NOT NULL,
  branch          TEXT,                  -- D11：imgbot / imgbot-2…（旧行 NULL）
  head_sha        TEXT,
  state           TEXT,                  -- open|closed|merged（merged 由 30 分钟巡检按 merged_at 回写）
  opened_at       TEXT, closed_at        TEXT,
  bytes_before    INTEGER,               -- D27：该 PR 内容的源/产物字节与图片数（多片按片记账）
  bytes_after     INTEGER,
  images          INTEGER,
  PRIMARY KEY (installation_id, repo, pr_number)
);
-- D11 迁移（老库手动执行，`db/schema.sql` 已含新列）：
--   ALTER TABLE pulls ADD COLUMN branch TEXT;

CREATE TABLE settings (                  -- 仪表盘/手动覆盖项（分支覆盖等）
  installation_id INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  key             TEXT NOT NULL,
  value           TEXT,
  PRIMARY KEY (installation_id, repo, key)
);

CREATE TABLE run_events (                -- §15.3：可观测性事件（"为什么"，不是日志副本）
  id          TEXT PRIMARY KEY,          -- crypto.randomUUID()（并发写不依赖计数器）
  run_id      TEXT NOT NULL,             -- = runs.run_id（Workflow instance id）
  ts          TEXT NOT NULL,             -- toISOString()，字典序 = 时间序
  phase       TEXT NOT NULL,             -- ingress|queue|lock|config|scan|optimize|commit|pr|report|finish
  event       TEXT NOT NULL,             -- <phase>.start|<phase>.end|<phase>.error|decision|health.*
  level       TEXT NOT NULL DEFAULT 'info',  -- info|warn|error（decision 恒为 info）
  reason      TEXT,                      -- decision 的 reason code（§15.2）
  image_path  TEXT,                      -- 仅图级 decision
  duration_ms INTEGER,
  payload     TEXT                       -- 附加 JSON，写入前截断到 2KB
);
CREATE INDEX idx_run_events_run ON run_events(run_id, ts);
CREATE INDEX idx_run_events_event ON run_events(event, ts DESC);
```

### 7.2 R2

| key 模式                   | 内容                                 | 生命周期                                      |
| -------------------------- | ------------------------------------ | --------------------------------------------- |
| `logs/workers/{DATE}/`（桶 `image-bot-logs`）     | Logpush `workers_trace_events` 的 NDJSON.gz（§15.4） | 30 天后转 IA，**365 天删除**（冷归档，不提供在线查询）；**不放 `image-bot-staging`**：该桶 `staging-expire-1d` 是全前缀 1 天过期，归档放进去次日即被删光 |
| `staging/{run_id}/{path}`  | 待优化/已优化字节                    | TTL 1 天（`cleanup` 步主动删 + 生命周期兜底）。**2026-12-01 核对：兜底规则此前并不存在**——桶上只有 multipart abort，`cleanup` 没跑完的对象会永久留下；已补 `staging-expire-1d`（expire 1 天，全前缀） |
| `payloads/{delivery_id}`   | 原始 webhook payload（可选，回放用） | TTL 7 天                                      |
| `oversize/{run_id}/{path}` | 走 Containers 的大图中转             | TTL 1 天                                      |

### 7.3 优化哈希缓存语义

- `scan-tree` 对每个候选 blob：`source_hash`（= blob sha）命中 `image_cache` ⇒ 跳过。**正负向两级**（2026-11-17）：`result_hash` 非空 = 已优化且已提交 → 统计进重放（PR body/commit message 的全量口径）；`result_hash` 为空 = 已判定 `not_smaller`/`decode_failed` → 直接跳过（免每轮重试，实测省 ~4 分钟/轮）。`unsupported`/`too_large` 不缓存（格式支持会演进）
- **正向行在 commit 成功后才回填**：阈值门可能整轮放弃提交，提前入缓存会让统计重放虚报"已在 PR 里"
- 分支重建（D5）不破坏缓存：缓存键是 `(repo, path, source_hash)`，与分支拓扑无关
- 用户手动改回某图 → blob sha 变化 → 自然重新优化（与原版行为一致）

---

## 8. 限额与预算

| 资源             | 每次运行预算         | 上限                     | 结论                                                                                   |
| ---------------- | -------------------- | ------------------------ | -------------------------------------------------------------------------------------- |
| Workflow 步数    | 7 + ⌈N/10⌉           | 1,024 free / 10,000 paid | 万图内无压力                                                                           |
| 步返回体积       | 仅 R2 key + 统计     | 1MiB/步                  | 清单分页                                                                               |
| Workflow 并发    | —                    | 25 free / 10k paid       | —                                                                                      |
| CPU/步           | 优化块最重           | 5min（`limits.cpu_ms`）  | 墙钟不限                                                                               |
| 隔离内存         | 单图峰值 ~3×像素字节 | 128MB                    | 解码峰值/15MB 守卫（§14.21）                                                           |
| GitHub API       | ~N+10 调用           | 5,000/hr/installation    | 内容写入 1 次（GraphQL `createCommitOnBranch` 内联全量 base64）；PR 总字节量是唯一约束 |
| 内容写入二级限速 | ~4                   | 80/min、500/hr           | 内联 tree 已规避                                                                       |
| Queue 消息       | 1 条/运行            | 128KB                    | 只传描述符                                                                             |
| R2               | N 图暂存             | 5TiB/对象                | TTL 清理                                                                               |

平台成本：Workers Paid（$5/月，含 10M req + 30M CPU-ms，超量 $0.02/CPU-ms 百万）+ D1/R2/Queues 免费额度 → 典型个人/中型用量**月成本个位数美元**；对比原版 Azure Functions 长驻容器显著更低。

**多租户护栏（D10）**：`QUOTA_DAILY_RUNS`（wrangler vars，默认 0=不限）限制每 installation 每 UTC 日启动的 run 数，在 `RepoLock.submit` 漏斗执行；仪表盘手动触发遇限返回 429 `quota_exceeded`。

---

## 9. 风险登记册

| #   | 风险                                                                                                                                                                                                      | 影响                     | 缓解                                                                       | 验证                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | `createCommitOnBranch` 的 Verified 徽章未按文档生效；`FileAddition` 二进制支持存疑                                                                                                                        | 体验差一档 / 阻塞        | §4.3 A→B→C 降级链                                                          | P1 第一周真仓实测                                                                                                                                                               |
| R2  | 内容写入二级限速（80/min、500/hr）                                                                                                                                                                        | 巨仓 PR 慢               | blob 写入分散到各 chunk 步（≤10/步）+ 步进重试退避消化 429；巨仓分批/分 PR | 用 2000 图夹具仓压测                                                                                                                                                            |
| R3  | ~~GIF 无现成 workerd 编码路径~~ **已关闭（2026-11-17）**：omggif+gifenc 纯 JS 落地（`src/optimize/gif.ts`）                                                                                               | ~~功能缺口~~             | 与原版 gifsicle 的差距记 §9-R6；gifsicle 级优化归 Containers 线            | 9 条单测 + 真仓 12 张 GIF 验证                                                                                                                                                  |
| R4  | ~~大图 OOM（128MB）~~ **已关闭（2026-11-17）**：守卫 + Containers 兜底双保险，3 张真仓巨图实测救回（−29.6%/−35.2%/−34.8%）                                                                                | ~~run 失败~~             | 尺寸守卫 + 容器通道 + 逐图 try/catch 隔离                                  | 15MP 夹具 + 真仓实测                                                                                                                                                            |
| R5  | `compressWiki`：wiki 仓对 Git Data API 支持未知                                                                                                                                                           | 功能缺口                 | 实测；备选 isomorphic-git（官方支持 Workers）                              | P2 实测 `owner/repo.wiki`                                                                                                                                                       |
| R6  | wasm 编解码与原版二进制压缩率不完全一致                                                                                                                                                                   | 数字略有出入（契约不变） | 明示"变小才替换"；基准回归集对比                                           | 建 20 图基准集记录前后对比                                                                                                                                                      |
| R7  | ~~GPL 编解码（gifsicle GPL-2、libimagequant GPL-3）传染性~~ **已定案（2026-11-17）**：Worker bundle 零 copyleft（gifenc/omggif（MIT）顶替、pngquant 不采用）；gifsicle 仅容器独立进程（mere aggregation） | ~~开源合规~~             | LICENSES.md §3 决策记录 + THIRD_PARTY_NOTICES.md                           | 发布前清单已闭环（LICENSES.md §4，2026-11-28 复查）                                                                                                                             |
| R8  | `ignoredFiles` glob→regex 等价性                                                                                                                                                                          | 配置行为不一致           | 用原版 `Test/` 夹具移植测试向量                                            | 单测对拍                                                                                                                                                                        |
| R9  | webhook 投递重复/乱序                                                                                                                                                                                     | 重复 PR                  | `deliveries` 去重 + run 幂等 + DO 锁                                       | 三方实测（2026-11-28，`scripts/chaos-webhook.mjs`）：双投递 202/`duplicate:true`；伪造签名 401；乱序（base 落后 head）→ `skipped_guard`/`stale_base`，不建 imgbot 分支、不开 PR |
| R10 | 巨型 mono-repo tree `truncated`                                                                                                                                                                           | 扫描不全                 | 检测 truncated → 分目录递归                                                | 夹具仓模拟                                                                                                                                                                      |
| R11 | 可观测性依赖两处 beta/未验（2026-12-02）：Workers traces 是 open beta（span 名与属性名「不作稳定接口」）、容器日志经 Logpush 导出未实测 | 排查缺一段，不是功能缺失 | 仪表盘与告警只绑 `run_id` 字段，不绑 span 名；`traces.enabled` 一行可回退；容器段回退为 CF 面板 7 天 + `x-run-id` 关联 | P0 验收：面板里能看到容器日志与 trace 树（§15.7） |

---

## 10. 分期计划与 DoD

### P1 — MVP（核心体验 ≈95%）

范围：ingress（HMAC+去重）→ run 编排（Workflow + DO 锁）→ 无损优化 **SVG/PNG/JPG** → 阈值 → commit → PR 开启；`.imgbotconfig` 的 `ignoredFiles`/`minKBReduced`；模板逐字复刻。

DoD：

1. 真实仓库端到端：push 图片 → 数分钟内出现 `imgbot` 分支 + `[ImgBot] Optimize images` PR，body/commit 与 §2.2 模板 diff 逐字一致
2. Verified 徽章决策落地（R1 关闭）
3. 20 图基准集：压缩率与原版差距记录在案
4. 幂等/防抖混沌用例通过（重复 webhook、连环 push）
5. 15MP 大图不炸 run（守卫生效）

### P2 — 功能全量

范围：有损模式、GIF（含补丁）、`schedule`、`compressWiki`、`prTitle/prBody` + magic tags、PR 原地更新、合并删分支、人类改动中止、30 分钟巡检、Containers 兜底。

DoD：§1.1 清单除仪表盘/计费外全部勾掉；R3/R5 关闭。

### P3 — 产品层

范围：Pages 仪表盘（OAuth、repo 开关、手动触发、分支覆盖、统计）、GitHub Marketplace/配额（可选）。

DoD：仪表盘操作与原版 `Web/` 行为对齐；多租户限额生效。

**状态（2026-11-28）**：仪表盘已落地（`public/` SPA + `src/dashboard/` OAuth/REST，操作对齐原版、文案见 D9）；计费层已落地（D17：五档 → 私有仓上限，`BILLING_MODE` 缺省 `off`，见 `src/quota.ts`）；Marketplace listing 文案已定稿并入库 `docs/marketplace-listing.md`；线上 listing 文案已人工改为定稿且三段逐字一致（2026-11-30 用户确认；`isDraft: false`、`isPublic: false` = 已提交审核、未公开，剩 GitHub 审核通过后发布）。多租户限额**实现完毕**（D10/D16/D17），实际生效取决于 `BILLING_MODE`。

**已撤下全部付费档（2026-11-28 后台删除，`GET /marketplace_listing/plans` 核实）：listing 只剩 `Open source`（15312，FREE \$0，`state: published`），原 Agency/Enterprise/Gold/Platinum（15417–15420）作废。** 依据是硬门槛而不是时机：付费计划要求 App 属组织（已转 `Alanpally`，✓）+ verified publisher + **≥100 installations**（实测 1，`scripts/installations.mjs`）；且这些计划删除前已 `state: "published"`，published 后不可编辑——改价只能删档重建、`plan_id` 随之变化。当时 0 订阅者，是唯一的零成本撤回窗口。

付费档加回的前置三条：① ≥100 installations；② verified publisher；③ `BILLING_MODE=marketplace` 的购买/升级/降级/取消端到端演练（含免费试用与 `pending_change` 语义——现 `src/ingress/webhook.ts` 对 `pending_change` 不落库）。加回时先 1–2 档，并先处理 `FREE_PRIVATE_CAP=0` 对现有免费私有仓用户的断崖（白名单/过渡期）；重上架后按新 `plan_id` 重填 `PLAN_PRIVATE_CAPS`（现仅剩 `15312→0`，见 `wrangler.jsonc` 注释）。

---

## 11. 开放问题（动手前需实测）

1. ✅ **已定案并落地（2026-11-17）**：走 §4.3 方案 A（GraphQL `createCommitOnBranch`），真实流水线 commit `f8e5ac7` 实测 `verified: true`（GitHub PGP 签名）。二进制 base64 保真、文本同规均已实测；备胎 B（openpgp.js）封存
2. ✅ **已实测（2026-11-17）**：REST Git Data API **不服务** wiki 仓（`github/gitignore.wiki` 等三个有内容的公共 wiki 全部 404，判别性实验）→ R5 走 **git 协议**（isomorphic-git，官方支持 Workers），wiki 模式 = clone→优化→直接 push 默认分支
3. ✅ **已实测（2026-11-17，`bench/workerd/` 真 workerd）**：workerd 提供全局 `ImageData`（无需 shim，`ImageDataLike` 解耦保留）；codec 计时单线程 8MP 边界全部在 5min/步预算内（jpeg-encode ≈980ms、png 编解码 ≈100ms、oxipng ≈8.5s）；`navigator.hardwareConcurrency=1`。数字与复现脚本见 `bench/WORKERD.md`（含 commit 载荷探针与"本地 dev 不执行 128MB 隔离墙"的注意项）
4. ✅ **全闭环（2026-11-17）**：oxipng = `@jsquash/oxipng` ST wasm **164KB**（MT 232KB 不适用，workerd 无线程，钉 ST）；jpegtran = **自建 wasm 147KB**（`tools/jpegtran-wasm/`，Docker+emscripten 编 IJG jpegsrc 10 的 `-optimize` 透传，setjmp 防 trap；`@chimok/jpegtran-js` 仅几何变换已排除）。两者均无 SIMD 依赖。**实测教训**：`jpeg_copy_critical_parameters` 必须在 `jpeg_read_coefficients` **之后**调用（否则 `output_width=0` 传成 `jpeg_width` → JERR_EMPTY_IMAGE）
5. ~~GPL 编解码的许可策略（R7）~~ **已定案（2026-11-17）**：bundle 零 copyleft，gifsicle 仅容器独立进程——见 LICENSES.md §3 与 §9-R7
6. ✅ ~~`ignoredFiles` 正则等价性测试向量~~ 已对拍：上游 `RepoConfiguration` MSTest 向量已移植进 `tests/config.test.ts`
7. ✅ **已闭环（2026-11-17）**：`@jsquash/png` 重编码比原文件更大的问题由 **oxipng 候选**解决——PNG 无损 = chunk 剥离 + oxipng 双候选取小（`src/optimize/png.ts` `createOxipngOptimizer`，tests/png-oxipng.test.ts 五条契约用例；bench 语料 PNG 实测 0%→37–92%）

## 12. 附录：调研来源

- 原版行为：`imgbot/Imgbot` 源码（`WebHook/` `CompressImagesFunction/` `OpenPrFunction/` `Common/` `Docs/`），本文引用的逐字模板出自 `PullRequestBody.cs`、`CommitMessage.cs`、`CompressionResult.cs`
- Workers/Queues/Workflows/Containers 限额：developers.cloudflare.com 对应 platform/limits 页
- WASM 运行时限制（禁 compile/instantiate(bytes)）：developers.cloudflare.com/workers/runtime-apis/webassembly
- 编解码可行性与实测基准：`bench/bench.mjs`（@jsquash mozjpeg/png/webp，3MP 样张 median-of-3；`cd bench && npm i && node bench.mjs` 可复现）；`node-libraries/wasm-image-optimization`（专为 workerd 提供入口）
- GitHub App on Workers 先例：`biw/cloudflare-github-actions-runner`、`cloudflarebase/cloudflarebase`、`universal-github-app-jwt` v2
- Workers+Containers 图像服务样板：`ccbikai/cloudflare-worker-image`（其 `v1` 分支为纯 Worker + jSquash，可作 P1 wasm 路线的生产对照）
- isomorphic-git on Workers（备选路径）：isomorphic-git.org/docs/guide-cloudflare-workers

---

## 13. P3 仪表盘技术设计（2026-11-17 评审通过）

### 13.1 总体形态与部署拓扑

| 决策                                                          | 备选                                                                                | 选择理由                                                                                                                                                                                                     |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **静态 SPA + 同域 Worker API**（单 `wrangler deploy` 出一切） | a) 原版式分离 auth 域（`auth.imgbot.net`）；b) Pages + Pages Functions；c) SSR 框架 | 同域 → cookie 天然同源，无跨域 CORS/credentials，少一个部署单元、少一对密钥。`wrangler.jsonc` 的 `assets.run_worker_first: ["/api/*","/healthz"]` + `not_found_handling: "single-page-application"` 承担分流 |
| **vanilla JS 单文件 SPA，零构建零依赖**                       | Vue（原版）、React、Preact+htm、Svelte                                              | 交互面窄（列表+表单+弹窗），框架 = 构建链 + 依赖维护，与"workerd 直跑"的仓库风格一致；代价见 §13.7                                                                                                           |
| 全量重渲染（`replaceChildren` + 重建 DOM）                    | 细粒度响应式                                                                        | 状态对象小、仓库数有限，全量重渲染 <1ms，换取无虚拟 DOM 的状态一致性                                                                                                                                         |

### 13.2 认证与会话（`src/dashboard/auth.ts`）

```
浏览器 → GET /api/auth/login → 302 github.com/authorize（state cookie：HttpOnly/Secure/SameSite=Lax，30min，Path=/api/auth）
      → GET /api/auth/callback?code&state → 对 state → code 换 user token（响应里的 refresh_token / expires_in 一并收下）
      → D1 sessions 插行（user_login/user_id/user_token/refresh_token/token_expires_at/expires_at）
        → Set-Cookie ib_session（随机 256-bit id，7 天，Path=/）→ 302 /

每个需登录的请求 → requireUser(cookie) → 读行 → 解密 token → 距到期 ≤5min？→ 刷新并写回 → SessionUser
```

- **cookie 只带 session_id，GitHub user token 只存服务端 D1**；HttpOnly + Secure + SameSite=Lax 三件套。
- **CSRF 双保险**：OAuth `state`（单次、绑定 cookie、30min）；logout 只收 POST（tests/auth.test.ts 锁定）。
- 会话过期即查即删（惰性清理）；`idx_sessions_expires` 留给将来定时清扫。
- 弃用 JWT 自包含会话：无法服务端吊销，且 token 依旧要存，不划算。
- **token 生命周期（D15）**：GitHub user token 8 小时过期，`requireUser` 是唯一收口点——剩余寿命
  ≤5min 且有 refresh token 就换新；GitHub 会轮换 refresh token，**响应给什么就写回什么**（没给则沿用）。
  换不到（4xx/5xx 不重试，网络异常最多试 2 次 = `REFRESH_MAX_ATTEMPTS`）→ 删行，前端翻回登录页；无 `refresh_token` 的旧行
  照旧可用，靠上游 401 收口。
- **静态加密（D15）**：配 `SESSION_ENCRYPTION_KEY` 后两个 token 均以 AES-256-GCM 落库
  （`v1:<iv-b64>:<ct-b64>`，每次随机 12 字节 IV）；未配 = 明文开发模式；解不开（换过 key / 格式坏）
  → 删行，**绝不把密文当 Bearer 发出去**。线上真行断言 `npm run verify:sessions`（只读，退出码即结论）。
- **已知限制**：同一 session 的并发请求可能同时越过刷新窗口，后一个拿着已轮换的 refresh token 被拒 →
  删行重登。仪表盘是单请求串行 + 用户手动操作，实测无影响；真要消除得在 DO 里排队刷新。

### 13.3 API 契约与授权（`src/dashboard/api.ts`，5 端点）

```
GET  /api/me                            → {login, userId, installUrl}
GET  /api/repos                         → ReposApiEntry[]（GitHub 可见仓 × D1 聚合；含
                                          lastRunImages/lastRunSavedBytes/lastRunError、
                                          mergedSavedBytes/mergedPulls/closedPulls/pullAcceptancePct、
                                          imagesOptimized）
POST /api/repos/{o}/{r}/optimize        → 202 {runId, started, coalesced, cooldownSeconds}   ← 手动触发入口
                                        → 429 {error:"cooldown", retryAfterSeconds} + Retry-After（距上次 manual 结束 <60s）
POST /api/repos/{o}/{r}/settings        → {enabled?, defaultBranchOverride?}
GET  /api/repos/{o}/{r}/stats           → {totals(+imagesOptimized), recentRuns[](+error,durationMs),
                                           pulls[], reasons[], reasonsWindowDays}
```

- 授权主体：**用户 token 判可见性**；写操作只投递 RunDescriptor，流水线用 installation token 执行——最小权限分离（§4.1）。
- 触发 = `REPO_LOCK.submit()`，复用 DO 合并语义：并发返回 `coalesced:true`，前端如实呈现"已在进行中"。
- 错误体统一 `{"error":"..."}`（401/403/400/502/500）。
- 列表聚合：每 installation **7** 条 D1 查询（最近 run / 节省量 / pulls 计数 / merged 节省量与接受率 / `image_cache` 图片数 / repos.enabled / 分支覆盖 settings），与仓库数无关；GitHub 侧 `Link` 翻页（10 页 × 100）。
- 仪表盘的两个"节省"口径必须并排：`totalSavedBytes` 是所有 run 的 `before−after`（Proposed，含未合并/重压），`mergedSavedBytes` 只算 `pulls.state='merged'` 的行（Merged）。接受率 = `merged / (merged + closed)`，没有定论时 `pullAcceptancePct=null`。
- `imagesOptimized` 是 `image_cache` 里 `result_hash IS NOT NULL` 的 `COUNT(DISTINCT path)`（受 `image_cache` 180 天保留期约束），不是把每轮 `runs.images_optimized` 相加（同一张图重压不会重复计）。
- `/stats.reasons` 来自 `run_events` 的 `decision`，固定 30 天窗口、按次数倒序取前 12；`granularity` 区分图级与 run 级（run 级码：`cache_hit` / `ignored` / `pr_limit` / `container_channel`），前端必须按单位展示，不能把"张"和"轮"混成一个数。`run_events` 只有 90 天，所以该窗口不能超过 90。

### 13.4 前端架构（`public/`）

- 状态机 `loading → loggedOut | error | ready`；单 state + Map 三件套（`branchDrafts` 草稿 / `repoNotices` 反馈 / `stats` 懒加载缓存）。
- 写操作悲观更新（成功才落 state），进行中禁用控件；失败行内可重试，不打断全局。
- 统计面板首次展开才拉 stats（懒加载 + 缓存）；PR 链 `/{owner}/{repo}/pull/{n}`。
- 可访问性：aria-label/expanded/pressed、`dialog.showModal()`、`prefers-color-scheme`。
- XSS 面：全程 `textContent`，零 `innerHTML`。

### 13.5 数据模型

- `sessions` 表（P3 前次提交）；repo 开关 → `repos.enabled` UPSERT；分支覆盖 → `settings.default_branch_override` UPSERT（NULL=清除）。
- **schema 漂移（已闭环）**：`repos.default_branch_override` 是历史遗留列；2026-11-28 核对远端
  `PRAGMA table_info(repos)` 已无此列，`settings` 表是唯一权威，`schema.sql` 只保留旧库的 DROP 提示。

### 13.6 与原版对照（偏差 = D9）

| 维度      | 原版 `Web/`                    | 本实现                                    | 性质           |
| --------- | ------------------------------ | ----------------------------------------- | -------------- |
| 框架/观感 | Vue 2 + Bootstrap              | vanilla + 自研编辑风主题                  | 偏差（有意）   |
| auth 域   | `auth.imgbot.net` 跨域 + axios | 同域 HttpOnly cookie                      | 等价且更简     |
| 操作面    | 装/退、请求优化、分支覆盖      | 同左 + 统计面板（原版无）                 | 超集           |
| 操作文案  | —                              | 逐字沿用（"Request new optimization" 等） | 对齐           |
| 轮询      | 30s 轮询 lastchecked           | 操作后即时刷新                            | 简化（可接受） |
| 计费墙    | Marketplace planId 门控私有仓  | 无（D2/D3）                               | 偏差（登记）   |

### 13.7 已知弱点与待办

1. ~~**前端 e2e 只覆盖 mock API**~~（2026-11-30 已补）：`e2e/` 的 5 个 spec 仍是 mock（快、无依赖），另加 `e2e/real/` + `playwright.real.config.ts` 的真实链路——`wrangler dev` 起真 Worker、真 D1（`db/schema.sql` + 种子 session），只有 GitHub 是假的（`GITHUB_API_BASE` 指向 `e2e/real/mock-github.mjs`）。3 条：会话 → repo 列表（读 D1）、开关写 D1 并跨刷新保持、手动触发拿到 202 + `started:true`。`npm run e2e:real`，CI 已接线。

   **2026-12-01 生产人工验收通过**（清单见 `docs/post-deploy-checklist.md`）：

   | 项               | 证据                                                                                              |
   | ---------------- | ------------------------------------------------------------------------------------------------- |
   | 真实 OAuth 回调  | `sessions` 0 → 1（`2026-11-30T15:51:22Z`）：`/api/auth/callback` 用 code 换 token 并**写远程 D1** |
   | 真实 GitHub 数据 | 仪表盘列出 3 个已安装仓库，与 `repos` 表逐行一致                                                  |
   | 远程 D1 写链路   | 仪表盘开关 → `repos.enabled` 1（打开）→ 0（关闭），D1 是唯一真相源                                |
   | 手动触发 run     | 202 → `runs` 落行（`trigger=manual`）→ **4.3–5.0s** 到 `skipped_nochange`（该仓已全部优化）       |

   **冷却（2026-12-01 决定并落地）**：验收时发现并发锁只拦"正在跑"，拦不住接连点击
   （实测 5 次点击产生 5 个 run，因为每个 run 只活 4–5 秒）。现在加第二道闸：

   - **后端**：`optimizeRepo` 在并发锁之前查"上一次 **manual** run 的 `finished_at`"，
     距今 <60s 就返回 **429** `{error:"cooldown", retryAfterSeconds}` + `Retry-After` 头，
     不启动 run；正在跑的那一轮仍是 202 `coalesced`（锁语义不变）。
   - **前端**：成功后按钮置灰并显示 `Just requested — try again in a minute`；
     429 时按服务端给的秒数置灰，并在提示里写出剩余秒数。
   - 测试：`tests/api.test.ts` 三例（刚结束 → 429 / 已过 60s → 202 / 仍在跑 → 交给锁），
     e2e 两例（置灰、429 文案）。
   - **生产实测（2026-11-30，版本 `8985759d`）**：冷却上线前（16:06–16:07）连点 3 分钟产生
     **5 个 run**；上线后单点 1 次 → 1 行（`5cc5beef`，4.2s）；间隔冷却窗口后连点 2 次 →
     **只有 1 行**（`e60658f4`，16:46:33，4.4s），第二次被置灰挡下。

2. ~~**user token 在 D1 明文（平台静态加密）**~~（2026-11-18 已补，见 D15；2026-12-01 复核本条并更正）：
   `SESSION_ENCRYPTION_KEY` 配置后 `user_token` / `refresh_token` 以 AES-256-GCM 密文落库
   （`v1:<iv-b64>:<ct-b64>`，每次随机 12 字节 IV），读写收口在 `src/dashboard/auth.ts`
   （`sealSecret` / `openSecret`）。生产 secret 已在列（`wrangler secret list` 含
   `SESSION_ENCRYPTION_KEY`）。**兼容矩阵**：未配 key = 明文开发模式（本地 `.dev.vars` 即此）；
   配 key 读明文行 = 照旧可用并在下次 refresh 时升级为密文；配 key 读不到 key 时写的密文 /
   格式损坏 = 解不开 → 删行强制重登（绝不"以为加密了其实明文"）。
   **远程真行断言**：`npm run verify:sessions`（`scripts/verify-sessions.mjs`）——只读查线上
   D1，断言 secret 在列 + 每行 `user_token`/`refresh_token` 都是 `v1:` 密文（3 段、IV 12 字节、
   密文 ≥16 字节）+ 时间戳可解析且 `expires_at > created_at`，退出码即结论；
   `tests/auth.test.ts` 另有一条按线上真行形状（96/148 字符密文、毫秒 Z 时间戳）构造的用例，
   断言换 key 后失败要闭：删行、且密文绝不作为 Bearer 发往 GitHub。

3. **部署验收记录（2026-12-01，版本 `b9632494` = main `2e2aacb`，含 #53–#58）**：

   | 项                         | 证据                                                                                                                              |
   | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
   | `schedule` 门限拦 push      | 推带 `"schedule": "daily"` 的 `.imgbotconfig` → `skipped_schedule` + `error=outside_schedule: daily`（16:34:37Z）                  |
   | 移除 schedule 后放行        | 同仓去掉该键再推 → `skipped_nochange`（16:35:57Z）                                                                                |
   | 手动触发绕开门限            | 门限生效期间 `POST /api/repos/AlanVane/org-notes/optimize` → `trigger=manual` 的 run 正常进入扫描（14:32:56Z，`skipped_nochange`） |
   | `installations` 记账        | 签名 `installation` webhook（`repositories: []`）→ 202 + 落行 `182631252 / AlanVane / User`                                       |
   | `pulls.state` 对账          | 部署前 31 行 `state='open'` 而 GitHub 三仓 open PR 全为 0；16:30 巡检后 open 归零、322 行全 `closed`                              |
   | 重复门限已清                | `load-config` 内 D22 判定只剩一处（grep 计数 1），每轮少一次 `SELECT MAX(created_at)`                                            |

   证据取法：`wrangler d1 execute image-bot-db --remote --command "…"`（`runs` / `pulls` / `installations`），
   webhook 用 `.dev.vars` 里的 `GITHUB_WEBHOOK_SECRET` 现签（`repositories: []` 不产生 run）。
   真仓用 `AlanVane/org-notes`（配置只有 `x-trigger` 标记，验收后已还原）。

5. ~~**wiki 通道线上零真实跑过**~~（2026-12-02 首次真跑通过）：`compressWiki: true` 触发链路
   `主 run（skipped_nochange）→ cleanup 追加 wiki 描述符 → wiki run（isomorphic-git clone→优化→push）` 一次走通。
   证据（`AlanVane/org-notes`）：wiki 仓 `org-notes.wiki` 由首推建立；wiki run `state=done`、
   `images_optimized=1`；wiki 侧提交作者 `image-bot-cf[bot]`、标题 `[ImgBot] Optimize images`；
   夹具 `sample.png` 2,885,501 → **39,106 B**（噪声 PNG + `compressionLevel:0`，oxipng −98.6%）。
   验证后已把 `compressWiki` 去掉、夹具从 wiki 删除（`test: remove wiki verification fixture`）。
   注：wiki 仓**没有 REST 接口**（§11-2），验证用的推送/克隆都走 isomorphic-git（Node http 客户端），
   与 Worker 侧同一条路径。

4. **installation token 缓存只在本 isolate 内有效**（2026-12-02 核对）：§4.1 的表格与正文长期写着
   「DO 内缓存并提前 5min 轮换」，实际是 `src/workflow/optimize-run.ts` 顶部的模块级 `Map`
   （`MEMORY_TOKEN_CACHE`），代码里也留着 TODO（"P2 换成 DO/KV 缓存"）。后果是**每个需要 token 的
   步骤都可能重新 POST 一次 `/app/installations/{id}/access_tokens`**：同一 run 的 10–70 个步骤里，
   只有落在同一 isolate 的那部分能复用。不影响正确性（token TTL 1h、提前 5min 轮换的语义由缓存
   实现执行），影响的是调用数与延迟——巨仓一轮可能多出几十次 token 换取。
   **要真做**：新增一个按 `installation_id` 分片的 DO（或把缓存放 `RepoLock` 同一 DO 的 storage），
   接上已存在的 `InstallationTokenCache` 接口即可；需要一次 `migrations` 增量。暂不做。
   **观测（2026-12-02 已加）**：`getInstallationToken` 在缓存未命中时打一行
   `auth: installation token fetch (cache no-cache|cold|expiring) installation=<id>`（不含 token）。
   用 Workers Logs 统计「每个 run 的这行数量」即是切换信号：稳态若接近每步一行，说明 isolate 复用率低；
   再叠加 GitHub 侧的 App 级 403，就是做 P2 的时点。

   **同日实测（`AlanVane/pictures`，用 `ignoredFiles` 只放开 `wallpaper/`：37 张 / 57MB，
   9 个 `optimize-batch-*` + 3 个 `commit-shard-*` + init/load/scan/open-pr/report/cleanup ≈ 17 步）**：
   `wrangler tail` 全程只有 **1 行** `cache cold`，其余步骤全部命中 —— 同一 run 的步骤确实落在同一 isolate。
   于是 P2 的收益只剩**跨 run 复用**（1 次/run → 1 次/小时/installation）：50 run/天时约省 26 次调用/天，
   相对 App 级预算可忽略。**结论：P2 在当前架构下不值得做**；除非将来观测到"一个 run 出现多行"，
   那说明步骤开始跨 isolate，才重新评估。

---

## 14. 巨仓分批 PR：方案决策（2026-11-28）

> **状态：已决定（2026-11-28）——走 C（多 PR 分片）**。A 经实测否决，B/D 不成立；
> 决策记录、五个输入的回答与实测数字见 §14.9，偏差登记见 §1.2 D18。
> 现状（2026-11-30 更新：分片已落地）：单 PR 三闸门同时生效——张数 `maxFilesPerPr`
> （默认 200，夹到 50–500）、源字节 20MB（= GraphQL 产物上限，§14.20）、正文 60k 字符；超出即开 `imgbot`、`imgbot-2`…
> （每轮最多 20 片，余下延后到下一轮，§14.13）。`skipped_payload` 只剩“单片张数本身超上限”
> 这类不可达分支；**>500 图的仓不再是永久缺口**：843 张 → 5 片、1153 张按波次交付
> （§14.12–§14.14、§14.19）。

### 14.1 问题

`projectedCount = optimized + plannedReplays`（本轮优化 + PR 里已有产物的重放），
超过 500 图或 10MB 就整轮跳过。典型受害者：文档站、主题仓、素材仓。

“跳过”不等于“能用”：用户看到的是每次 push 都没有 PR；能自救的只有
`ignoredFiles` 或调高 `minKBReduced`——两者都要求用户自己算。

### 14.2 三条硬约束（先摆出来，否则方案会跑偏）

1. **PR 正文有长度上限**（经验值 65,536 字符，超出 GitHub 返回 422；落地前须真仓确认）。
   当前模板每个文件一行：`| path | 1,234.56kb | 987.65kb | 25.00% |`，固定开销约 39 字符，
   再加路径长度。实测（`tests/pr-body-size.test.ts`，2026-11-28）：500 行 @40 字符路径 =
   39,569；@60 = 49,569；800 行 @60 = **78,969**；900 行 @40 = **70,769**。
   ⇒ 上限 65,536 时：40 字符路径约 820 行封顶，60 字符路径约 650 行。
   **单 PR 的天花板不是 API，而是正文模板本身。**
2. **D5 单 commit 不变式**：`imgbot` 分支 = base + 单 commit，每轮整体重建、一次性 force 落地；
   PR 内容靠重放（旧 tip 树里的 blob）重建；直接把分支重置到 base 会触发 GitHub 自动关闭 PR。
3. **Worker 预算**：128MB 内存；10MB 原始字节 → ≈13.3MB base64 的请求已实测可通
   （§14.20 抬到 20MB 原始字节 → body ≈26.7MB；§14.19 实测 22MB body 通过），再大没有数据。任何“提高上限”的方案都得先量这条。

### 14.3 选项

| 代号 | 方案                            | 一句话                                             |
| ---- | ------------------------------- | -------------------------------------------------- |
| A    | **提高上限**（500 → 800/900）   | 只改常量 + 文档；把天花板顶到正文上限附近          |
| B    | **单 PR 多 commit**（分片提交） | 同一个 PR，N 个 chunk commit，最终 force 到 tip    |
| C    | **多 PR 分片**                  | `imgbot`、`imgbot-2`…，每片 ≤500 图，各自单 commit |
| D    | **增量推进**                    | 每轮只做 500，剩下的“下一轮继续”                   |
| E    | **不做**                        | 保持现状，只维护文档与错误提示                     |

**为什么 B 和 D 单独都不成立**：

- B 解决了请求体大小，但 PR 正文仍需列出全部文件 → 2000 文件照样超 65k。
  除非正文截断（“+1500 more”），那已经偏离 §2.2 的逐字模板，等于另一条偏差。
- D 的致命处：PR 内容是**累积**的（本轮优化 + 重放），一旦 PR 已有 500 个文件，
  下一轮无论只优化多少，`projectedCount` 仍然 >500。要么放弃重放（那 PR 会掉文件），
  要么就是 C。

### 14.4 对比

| 维度            | A 提高上限        | B 多 commit                  | C 多 PR                  | E 不做         |
| --------------- | ----------------- | ---------------------------- | ------------------------ | -------------- |
| 用户看到几个 PR | 1                 | 1                            | N（2–4）                 | 0              |
| 2000 图可行     | ✗（正文上限）     | ✗（正文上限）                | ✓                        | ✗              |
| 对 D5 不变式    | 不动              | 破坏（每轮重建 N 个 commit） | 每片仍满足               | 不动           |
| 合并/删分支     | 不变              | 不变                         | 要按片维护 + 巡检        | 不变           |
| 实现成本        | 0.5 小时（+实测） | 1 天                         | 1–2 天                   | 0              |
| 与上游偏差      | 无                | 中（commit 拓扑）            | 大（分支名/多 PR）       | 无（但功能缺） |
| 主要风险        | 请求体/内存没量过 | 正文仍爆、重放归属复杂       | 多 PR 心智负担、分支清理 | 大仓永远不可用 |

### 14.5 决定（2026-11-28，取代原推荐）

原推荐是“先做 A（把上限提到 800）”。**A 已被 §14.2 的实测否决**：800 行在 60 字符路径下
就是 78,969 字符，直接超限；“提到 800”只对 ≤43 字符的短路径成立，不是能对外承诺的规则。

因此：

1. **走 C（多 PR 分片）**，每片同时受三个上限：`maxFilesPerPr` 图（D19，默认 **200**，
   夹到 [50,500]）、**源字节 20MB**（产物 < 源 ⇒ 安全上界；= GraphQL 产物上限，§14.20）、估算正文 ≤60,000 字符
   （给 65,536 留约 8% 余量）。**单轮最多 20 片，超出的片延后到下一轮**——不再把片放大到
   `ceil(n/20)`（那会突破字节预算，正是大图仓送不出去的原因）。
2. 每片仍是 `base + 单 commit`（D5 语义按片保留），各片**不要求同时合并**，
   每片只统计本片文件。
3. **A、B、D 都不做**：A 覆盖不了长路径，B 仍被正文卡死，D 与重放累积相矛盾（§14.3）。
4. 阶段与 DoD 见 §14.9。

### 14.6 五个输入（已答复，2026-11-28）

1. **目标客户里大仓占比**：Marketplace 上文档站/主题仓是否是主要客群？（没有数据就先做 A）
2. **能否接受多个 PR**：`imgbot-2` 这类分支名会出现在用户仓库里，删分支逻辑、人类改动守卫、
   巡检都要按片走。
3. **多 PR 的合并语义**：是否要求同时合并？（不要求，但“合并一个删一个分支”的现有逻辑要改）
4. **统计口径**：C 之下每个 PR 只统计本片文件，PR 正文的 `*Total` 不再是全仓总数——可接受吗？
5. **预算**：C 需 1–2 天实现 + 一次真仓验证（需要 800+ 图的夹具仓）。

### 14.7 不做的后果（要写进对外文案）

> ~~500（或提高到 800 之后仍超）的仓，行为是 `skipped_payload` + 一条带数字的 `runs.error`。~~
> **2026-11-28 真仓修正**：分片之后，"张数"不再是天花板，**字节**才是——单 PR 的产物预算
> 10MB × 每次最多 20 片 ≈ **200MB/次**（§14.20 起 20MB × 20 ≈ 400MB/次）。超过就 `skipped_payload`（带数字）。
> 实测样本（`AlanVane/pictures`）：843 张小图（9MB）→ 5 个 PR，-19%；而同仓
> `bing-wallpaper/` 273 张 / **1.46GB** 永远送不出去（见 §14.12）。
> 也就是说 listing 里 “compresses every PNG/JPEG/GIF/SVG it finds”
> 在**大图仓**上不成立——这是继 WebP（§6.5）之后第二处“文案大于实现”的地方，必须一起管住。

### 14.8 若实施 C：影响面清单

- `src/workflow/optimize-run.ts`：commit 步骤分片、open-pr 循环、`pulls` 记账按分支；
- `db/schema.sql`：`pulls` 主键需含分支名（现在是 `(installation_id, repo, pr_number)`）；
- `src/ingress/webhook.ts`：合并后删分支 → 按片判断；
- `src/ingress/scheduled.ts`：巡检要扫多分支；
- `public/app.js`：仪表盘 PR 列表出现多行；
- `DESIGN §2.1`（分支/PR 契约）、§5.1（状态机）、§9-R2（限速）、文案三处；
- 测试：分片边界、每片 body 归属、合并删分支、人类改动守卫。

### 14.9 决策记录（2026-11-28）

**五个输入的回答**：① 目标客户里大仓占比 **暂无数据**（不影响决策：C 覆盖任意规模，
A 的“够用”没有依据）；② 接受 `imgbot-2` 这类分支与多个 PR；③ 多 PR **不要求**同时合并；
④ 每片只统计本片（`*Total` 不再是全仓总数）**可以**；⑤ 接受 1–2 天实现 + 一个 800 图夹具仓。

**据此登记 D18**（§1.2），按 §14.5 走 C。

| 阶段 | 内容                                                                                                                                                                                                                                                 | DoD                                                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1   | `src/log.ts` + 68 处收口 + `x-run-id` + PR 隐藏标记 | **已完成（2026-12-02）**：67 处 `console.*` 全部收口（`src/log.ts` 之内除外），`createPrBody(..., { runId })` 追加 `<!-- imgbot-run: … -->`（不传则逐字节不变，有单测）。`x-run-id` **推迟**：容器 `server.mjs` 目前不读该头，且镜像重建被镜像源阻。**落地实证（2026-12-03，版本 `3aa7f1c5`）**：R2 批次里出现 `{"event":"auth.installation_token_fetch","installation_id":…,"cache_reason":"cold","level":"info"}`，即结构化字段原样进了 archive。**真仓验收（2026-12-03，PR #36，run `9cc105ee`）**：PR body 末尾确有隐藏标记；按 `run_id` 从 archive 只捞到 **1 行**（`commit.sticky_plan`）——67 处收口只转换了**已有的** error/skip 分支，happy path 没有 phase 边界，所以「全链路」要等 §15.3 的 `run_events` 或补 `phase.start/end` 日志。**phase 边界已补（2026-12-03）**：13 处 `step.do` 外层包 `timed(log, phase, …)`（进 `phase.start`、出 `phase.end` + `duration_ms`、抛 `phase.error` 后重抛），另有 `ingress.queued` 与 `queue.dispatched` 两个跳转事件；注意 Workflow 重放时这些日志会重复出现一次。**phase 边界落地后实测（2026-12-03，run `274fdf18`，版本 `0ac05a2b`）**：同一流程产出 15 条带 `run_id` 的时序事件，`ingress.queued → queue.dispatched → lock.start/end(183ms) → config.start/end(1599ms) → scan.start/end(654ms) → commit.start/end(513ms) → report.start/end(163ms) → finish.start/end(657ms)` |
| P2   | commit/open-pr 循环：每片 `base + 单 commit`，分支 `imgbot`/`imgbot-2`…，重放从各片 tip 树合并查找                                                                                                                                                   | ✅ 单测 + 接线断言；真仓 60 图 / 2 片 + 合并后收敛已验证（2026-11-28，§14.11）；**「800 图 / 4 片」不再单独跑**——同等规模已被 `pictures` 真仓覆盖：843 张 → 5 片（200×4 + 40），合并首片后跨片重放重打包成 4 片、640 个文件逐字节核对（§14.12）；1153 张全仓放开后按波次交付（≤20 片/波，D1 记录 11 轮 `pr_open`，19–44 张/轮），含 16.6MB 分片全 GraphQL Verified（§14.14、§14.19） |
| P3   | 对账（方案 A）：每轮列 `imgbot*` 分支与本轮计划比对，计划外即清（连开着的 PR 一起关，否则会出现内容重叠的两个 PR）；计划在 `skipped_nochange` 时也权威——重放计入计划，待合并的 PR 因此不会被误删；webhook 不再盲删；巡检按 `imgbot(-n)?` 逐分支补 PR | ✅ 单测 4 条 + 接线断言；真仓：合并第一片后 `imgbot-2` 被关闭并删分支，合并完零残留（2026-11-28）；巡检多分片补 PR 的接线测试 4 条（2026-11-30，`tests/scheduled-sweep.test.ts`：逐分支补 PR / open PR 跳过 / 人类 tip 不碰 / 无分支零调用）。**已完成（2026-12-03）**：`reportHealth` 随 `*/30` 巡检执行；两条 Grafana 规则已建并验证投递（临时 `vector(1)` 规则 firing → 收到邮件 → 已删） |
| P4   | 文案：`/docs/`、README、listing（“可能开多个 PR”）                                                                                                                                                                                                   | ✅ README + `/docs/`（2026-11-28，含 `maxFilesPerPr` 字段与“每片只报本片”）；**Marketplace listing 文案已入库并人工应用到线上**（2026-11-30 用户确认完成，GraphQL 复核三段逐字一致；`isDraft: false`/`isPublic: false` = 审核中，剩公开发布）                                                                                                                                        |

**P3 之后的收尾语义**：合并不再触发“盲删 imgbot”；改由下一轮 run 在 cleanup 里对账——
列 `imgbot*` 分支、与本轮计划比对，计划外的关 PR + 删分支。计划的计算**先于**“无事可做”
的提前返回：只有重放的 run 也会算出计划（2026-11-28 实测教训），所以待合并的 PR 不会被误清。
成本护栏：只有重放、单片、且内容与现有 `imgbot` tip 一致时仍走 nochange，不重传整份 PR。
**已部署并真仓验证（2026-11-28/29）**：不再需要单独的 >200 张夹具——`pictures` 843 张 → 5 片、
合并首片后重打包成 4 片（§14.12），1153 张全仓按波次交付（§14.14、§14.19）。

**回滚**：P1/P2 落地后若真仓表现不佳，可用 env 开关退回“单片 + `skipped_payload`”；
`pulls` 多出的行和已开的多 PR 可人工关闭，不需要回滚数据。

### 14.10 交接：三轮真仓实测的结论（2026-11-28）

**已验证可用**：60 张图 + `maxFilesPerPr: 50` → 2 个分支 / 2 个 PR（#8/#11/#14/#17 均为 `imgbot` 50 文件 + `imgbot-2` 10 文件）；合并第一片后 `imgbot-2` 会被对账删除，收敛方向正确。

**未解决（分片默认已回退到 500 止血）**：合并第一片后，新 PR 只含 **1 个文件**，应为剩下的 10 个。跨分片重放的修复（合并所有 `imgbot*` tip 的树）写了但**未见效**。→ 根因与修复见 §14.11（2026-11-28 当日晚些时候）。

**排查时踩到的三个坑**：

1. `PATCH /git/refs/heads/imgbot-2` 对新分支返回 422 → 必须先 `ensureRef`（已修）。
2. 对账最初把“本轮无提交”当“所有分支都该删”，误删待合并 PR → 计划必须包含重放（已修）。
3. 步骤输出里的 `debug` 字段在 `workflows instances describe` 中读不到（被截断/转义）→ **诊断数据要写 D1，不要挂 step output**。

> **已关闭（§14.11）**：根因是重放解析到了 base 原图（`if (!oldTipTree.has(path))` 先到先得），修在
> `replay-plan.ts` 的三级解析 + 七例单测。当初建议的"抽可注入 client 复现"因此不再需要。

**回滚**：`DEFAULT_MAX_FILES_PER_PR` 改回 500 即关闭默认分片（2026-11-28 修复前用过一次；
现已按 §14.5 恢复默认 200，并做过一次真仓验证，见 §14.11）；分片代码与测试保留。

### 14.11 根因与修复：重放解析到了 base 原图（2026-11-28）

**结论：不是“重放找不到”，是“重放找错了”。** run `a6a59870`（PR #19）的 `commit` 步骤
debug 是 `{"optimized":1,"replayed":10,"planned":10,"stale":0,"branches":["imgbot","imgbot-2"]}`
——计划数一直是 10，所以问题被前四轮的“计数”视角完全遮住了。

**机制**：分片分支的树都是 `base + 本片 commit` 的**全量**树。`imgbot` 的树里同样有
`imgbot-2` 那 10 个路径，内容是 base 原图。旧代码把各片 tip 合成查找表时是“同路径先到先得”
（`if (!oldTipTree.has(path))`），于是这 10 条重放全部解析到 `imgbot` 里的**原图 blob**：
提交内容与 base 字节相同 → GitHub 不改这些文件 → PR 里只剩那 1 个真被重新优化的文件。
合并后 base 已含产物的路径会被 `baseTreeMap` 过滤，但**同轮里别的片**的路径没有这层保护。

**修复**（`src/workflow/replay-plan.ts`）：解析改成
① 优先取 `image_cache.result_hash` 命中的 blob（提交成功后缓存行刷成真实 blob sha，最权威）；
② 否则取任一 tip 里**与 base 不同**的版本（历史行 `result_hash` 还是内容指纹时走这条）；
③ 只有与 base 相同的版本 → 视为陈旧（绝不把原图当产物提交）；
④ 所有 tip 都没有该路径 → 陈旧，删行等下一轮重优化。
顺带的护栏：分片 tip 树被截断（§9-R10）时与 base 树截断同等处理——有丢行就 `failed`，
不删缓存行。

> ⚠️ **②是错的，已被真仓打回**：分片分支的树是"该分支创建时的 base + 本片 commit"，所以
> 外片路径在这棵树里是**更旧的 base 版本**，可能是未优化的原图。"与 base 不同"证明不了
> "是我们的产物"——第一版修复在 PR #25 上把 `04x.png` 从 4468B 的产物回滚成 33939B 的原图。

**最终判据（现行实现）**：候选 blob 必须同时满足
① `≠ base 里的内容`；② 属于该 path 的**记账产物集合**（`image_cache` 全部 `result_hash`）；
③ 字节数与缓存行 `afterBytes` 一致（两处都已知时）。任一不满足 → 陈旧行（删行 + 下一轮从
base 重新优化），**绝不拿原图凑数**。实测坑：一条损坏的缓存行（`result_hash` 指向原图）能让
② 通过，只靠 ③ 的大小交叉校验才拦得住。

**可测性**：`commit` 步骤用的 GitHub client 抽成 `ReplayGithub`（4 个方法），
`scanShardTips` / `resolveReplays` 由 `tests/replay-shards.test.ts` 用假 client 覆盖
（8 条：跨片解析、单片回归、陈旧行、历史指纹回落、合并后再规划收敛）。

**验收口径（下次真仓跑）**：60 图 + `maxFilesPerPr: 50` → 2 个 PR；合并 `imgbot`（50 文件）
后新开的 PR 必须含 **10 个文件**（不是 1 个、也不是 0 个），`imgbot-2` 随后被对账删掉。

**真仓验证（2026-11-28 晚，已通过）**：

1. 部署后重推夹具（60 图 + `maxFilesPerPr: 50`）→ PR #20 `imgbot` **50 文件**、#21 `imgbot-2` **10 文件**；
2. 合并 #20（squash `aa3b4ab`）→ PR #22 含 **11 文件**：051–060 这 10 个残留重放（逐个比对 blob sha
   与 base 不同，产物真的带过来了）+ `041.png`（合并后的图再压一次仍更小，见下）；
   `imgbot-2`/PR #21 被对账关闭并删分支；
3. 合并 #22（`4aa651e`）→ 下一轮 `skipped_nochange`、无 PR、`imgbot*` 分支零残留；
4. 夹具清场（`e24e162`），master 回到干净状态。

**真仓验证（第二轮，修复"回滚"回归后 2026-11-28 23:1x–23:3x）**：

1. 清场后重推同批夹具（字节相同 → blob sha 相同）→ 第一轮 run 只做陈旧行清理（`stale:60`，
   `planned:0`，不交空 PR）；再触发一次 → 优化 10 张（041–050 早已是 base 里的产物，
   被 own-artifact 规则正确跳过）→ PR #26 **恰好 10 个文件**（051–060，逐个与 base 不同），
   **041 不在里面**；
2. 合并 #26 → 下一轮 `skipped_nochange`、`images_optimized:0`、无 PR、`imgbot*` 零残留；
   041 也没有再被"二次压缩"出一个 2 字节 PR；
3. 夹具清场，master 无 `shard-fixture/`。

**own-artifact 规则（`e151b85`）依据的测量**：那次"多出来的 2 字节文件"是 `041.png` 4468→4466，
解码后像素 0 差异（504000 个通道值全等）——无损再编码，没有累积降质；但每轮白付一遍全仓重压。

**已知残留（已被 `e151b85` 修掉，2026-11-28 晚）**：合并后 base 里的 blob sha 与缓存
`source_hash` 不匹配，已被优化的图会被重新扫描一遍（`images_total` 因此 ~388），个别图能再压
更小（041）→ 每次合并可能多出一个"只有 1–2 个文件"的 PR。实测那一例是**无损**的再编码
（4468→4466 bytes，像素 0 差异），所以没有累积降质，但每轮白付一遍全仓重压 + 冒出噪音 PR。
修法：`scan-tree` 通过 `classifyScanEntry` 多认一种情况——`entry.sha` 命中该 path 任一
`result_hash` 即判定为"base 已是我们自己的产物"，直接跳过；正/负向缓存行仍优先，所以用户把
图还原成原图时照常重放。代价：换 codec 或改 `aggressiveCompression` 不再追溯重压已合并的图
（与"未合并的图源 sha 命中即重放"保持一致，追溯重压应由独立开关承担）。

### 14.12 真仓验证：`AlanVane/pictures`（2026-11-29）

**样本**：私有仓，1153 张图 / 1.52GB。分四个目录：`icons/` 818 张（6MB）、`logo/` 25 张（3MB）、
`wallpaper/` 37 张（57MB）、`bing-wallpaper/` 273 张（**1458MB**，11 张 >15MB，最大 25.6MB，
走容器通道）。

**做法**：只放开 `icons/` + `logo/`（临时 `.imgbotconfig` 排除两个壁纸目录），走真实 push 路径。

**结果（全部通过）**：

| 阶段       | 结果                                                                                    |
| ---------- | --------------------------------------------------------------------------------------- |
| 首次运行   | 843 张扫描、840 张优化（3 张 not_smaller/unsupported）→ **5 个 PR**：200/200/200/200/40 |
| 合并第一片 | 剩余 640 张**跨片重放**重新打包成 4 个 PR；`imgbot-5` 关闭 + 分支删除                   |
| 逐字节核对 | 4 个 PR 共 640 个文件，**640 个字节与 base 不同**，0 个未变、0 个变大                   |
| 全部合并   | 再跑一轮 `skipped_nochange`、`images_optimized:0`、`imgbot*` 零残留、无 open PR         |
| 收益       | 840 张图标 8.74MB → 7.08MB（**-1.58MB / -19%**）                                        |

**新发现 A（已修，`c24d8e3c`）**：`commit` 步逐张串行取重放 blob（每张一次 GitHub 请求）

- 逐条串行写 `image_cache`，200 张/片 ≈ 100s；640 条重放直接把 5 分钟步骤超时撑爆，
  重试再超时 → run 永远完不成（真仓实测 300s 超时）。修法：`mapLimit(8)` 并发取 blob
  （内存上界 = 单片 10MB 预算）+ D1 `batch()` 按 100 条分组写 + commit 步预算提到 10 分钟。
  实测同一步骤 **300s 超时 → 56s**。

**新发现 B（未修，需要设计）**：交付天花板是**字节**不是张数——单 PR 10MB × 20 片 ≈ 200MB/次。
`bing-wallpaper/` 1.46GB 因此永远 `skipped_payload`；更细的问题是**单张压缩后 >10MB 的图
即使独占一片也交付不了**。要支持这类仓需要：

1. 分片按**估算产物字节**切（现在是张数 + 正文字符，字节只在提交前事后检查）；
2. **多轮交付**：每轮只发 ≤20 片，未发的留到下一轮（需要"本轮预算"语义 + 巡检推进）；
3. 单张超预算的策略（提高单 PR 上限需重新实测 GraphQL payload；或走 slim 通道/跳过并明示）。

**现场**：`pictures` 里保留了临时的 `.imgbotconfig`（排除两个壁纸目录），图标已优化并合并；
壁纸目录保持原样未动。

### 14.13 多轮交付（2026-11-29）：张数、字节、正文三闸门 + 波次

**能不能保留按张数交付？** 能，而且不是"二选一"：三个上限**同时生效、谁先到谁收口**。

| 闸门                            | 值                                 | 管什么                           |
| ------------------------------- | ---------------------------------- | -------------------------------- |
| 张数 `maxFilesPerPr`            | 默认 200（50–500，用户可见）       | 一个 PR 最多几个文件（审阅体验） |
| 源字节 `PR_SOURCE_BYTES_BUDGET` | 20MB（= GraphQL 产物上限，§14.20） | 这个 PR 能不能真的送出去         |
| 正文 `PR_BODY_CHAR_BUDGET`      | 60k 字符                           | GitHub 的正文长度                |

小图仓：张数先到 → **行为与之前完全一致**（默认 200 张/PR）。大图仓：字节先到 → 200 张用不满，
一个 PR 3–4 张（20MB 预算 × 实测 1.18x 压缩；§14.20 之前是 1–2 张）。`maxFilesPerPr` 从"唯一上限"变成"上限之一"，语义（最多几张）没变。

**为什么可以用源字节当产物预算的上界**：契约是"严格变小才替换"（`dispatch` 只接受
`candidate.length < originalSize`），所以产物字节 < 源字节恒成立。按源字节切，永远不会出现
"提交时才发现超预算"（旧实现是事后检查 → 整轮 `skipped_payload`）。

**波次（本轮预算）**：`scan-tree` 先切好，只优化本轮能交付的那几片；剩下的**本轮不优化**
（不是优化完再丢），下一轮它们仍是"未优化"的候选，自然接上。预算 = 20 片；
重放产物先占位（`ceil(replayBytes / 10MB)` 片），余下的片才给新图。收益：大图仓的 CPU
消耗按轮封顶，不会一次烧掉整仓。

**片数硬顶的实现变了**：`shardForPullRequests` 不再"放大片以凑 20"，而是返回自然切片；
`planWave` 取前 20 片、其余计入 `deferred`；`commit` 侧再兜一次 `trimShards`——只允许延后
**整片都是新优化**的片，含重放的片必须保留（重放属于已经开着的 PR，丢了就是数据回退）。

**代价（要先说清楚）**：按源字节切很保守。~~照片压缩比 5–10 倍~~ → **实测产物/源 ≈ 0.85（1.18x，§14.20）**，
所以 20MB 源预算装 3 张 5.3MB 壁纸（§14.20 起；此前 10MB 只装 1 张）；
`pictures/bing-wallpaper`（273 张 / 1.46GB）从"约 14 轮 × 20 张"降到约 5 轮。
~~改善方向（未做）：按实测压缩比估算产物字节来打包，提交时再按真实字节核对/重切~~
→ **已评估并否决（§14.20）**：压缩比只有 1.18x，估算只多装 18%，不值"估算 → 提交重切 → 兜底"的复杂度；
真正的杠杆是把切片预算抬到 GraphQL 产物上限。

**单张超预算的例外**：单张**源**就 >20MB 的图独占一片（不丢文件、不死循环）；~~产物 >20MB 时提交按 §14.19 走 REST 通道（仍能交付，只是没有 Verified 徽章），不再 `skipped_payload`~~
→ **2026-11-30 反转（§14.23）**：产物 >20MB **不交付**（`product_too_large` + PR 披露 + 负向缓存，
不再每轮重压），REST 只剩 GraphQL 故障时的 fail-open。源 >20MB 独占一片的规则不变。

**真仓验证（2026-11-29，`org-notes`）**：推 3 张 5.36MB 噪声 PNG（张数上限 200 远未到，
字节先到）→ **3 个 PR，每个 1 个文件**（旧行为：3 张进同一个 PR = 16MB → `skipped_payload`）。
合并第 1 个 → 剩余 2 张重打包成 2 个 PR（`imgbot-3` 被对账关掉）、`images_optimized: 0`
（已合并的那张被 own-artifact 识别，另两张走重放）。清理后：无分支、无夹具、`skipped_nochange`。

**同一轮发现的另一个限制（已修 ②，2026-11-29，见 §14.16）**：4 张 2.56MP / 7.3MB 的**噪声** PNG 让 `optimize-batch`
步直接 `Worker exceeded memory limit`（run `failed`）。这类图既没过 8MP 也没过 15MB 的容器闸门，
却在高熵 PNG 上把 128MB 打满。真实图片几乎不会这样（2.56MP 的 PNG 通常 <2MB），所以优先级低；
两个方向：
① 容器闸门改成"估算解码内存"（`width × height × 4 + 候选缓冲`），而不是只看像素/字节（**已做，§14.21**）；
② `optimize-batch` 里对单张失败做隔离（~~现在一张 OOM 会带走整个 run~~ → §14.16：源字节切块 +
单图兜底步，run 不再被一张图判死）。

### 14.14 大图交付：超预算分片改走 REST 通道（2026-11-29）

**问题**：默认（非 aggressive）JPEG 只做"段剥离 + Huffman 重优化"（`dispatch.buildCandidates`），
UHD 照片的产物基本仍在 10MB 以上。`createCommitOnBranch` 的 envelope 装不下 →
旧行为是整个 run `skipped_payload`，**一张大图就能判死整轮**，与"处理全部图片"的目标直接冲突。

**方案**：按单片载荷选通道（`deliveryRoute`）。

- 预算内 → `graphql`（`createCommitOnBranch`，GitHub 自动签名，PR 带 Verified 徽章，R1 原样）；
- 超预算 → `rest`：`createBlob` 逐张上传内容（单个 blob 上限 100MB）→ `createTreeWithShas`
  （请求体里只有 blob sha）→ `createCommit` → force 分支。**请求体与图片字节数无关**，
  25MB 的图也能交付；重放直接引用已有 blob sha，不重传。
- 单 PR 路径同样接入（大图仓修好一个图就靠它）。

**代价**：REST commit 不是 GitHub 签名的 → 那个 PR（仅大图分片）没有 Verified 徽章。
这是 R1"一律 Verified"的显式例外，换来的是大图可以被交付。

> 2026-11-29 修正（§14.19）：这条"例外"覆盖的范围被实测缩小了一个数量级。当时的 10MB 是
> **自设**预算而非 GitHub 限制——45MB 才是硬上限，31MB body 实测仍 `verified: true`。现在
> 产物 20MB 以内一律走 GraphQL（含 10.4/11.5/11.6/16.6/16.6MB 那 5 片），REST 只剩
> "GraphQL 通道 fail-open" 一种触发条件 —— 原文还列了 ">20MB 产物"，那条已被 **§14.23
> （2026-11-30）**取消：产物 >20MB 直接不交付，不再降级 REST。

**行为变化**：

1. 大图不再让整轮 `skipped_payload`；`skipped_payload` 只剩"分片张数本身就超上限"这种不可达分支。
2. 分片仍按源字节切（当时 10MB；**§14.20 起 20MB**），所以大图通常独占一片 → PR 里就 1–4 个文件。
3. 提交里若记录的 `result_size` 与实际 blob 有出入（陈旧行），graphql 路径的超限检查会**改走 REST**，
   不再判死整轮。

**验证**：`tests/large-image.test.ts` 钉住"默认通道不降质换体积"（收益 <25%）与"要么严格变小、
要么按契约跳过"；`deliveryRoute` 三条边界单测；`pr-shards` 的接线断言确认 commit 步调用两条通道。

**真仓验证（2026-11-29，`AlanVane/pictures` 全仓放开）**：删掉临时的 `.imgbotconfig`（不再排除
壁纸目录）后跑第 1 波：

- 1153 张里 840 张图标已是 base 里的产物（own-artifact 跳过），待处理 ≈310 张 → 本轮切片 20 片、
  **优化并交付 27 张**，其余延后（片数预算）；
- 20 个 PR，其中 **15 个走 GraphQL（commit 已验证）**、**5 个走 REST（未签名）**，
  这 5 个的产物正是 **10.4 / 11.5 / 16.6 / 16.6 / 11.6 MB** —— 换旧实现它们会让整轮
  `skipped_payload`，现在能正常交付（这是"处理全部图片"从不可能变成可能的直接证据）；
- 每片按源字节切（当时 10MB，**§14.20 起 20MB**），所以照片当时通常 1–2 张/PR。

**推进方式**：波次靠合并推进——合并这一波（20 个 PR）会触发下一轮，再交付下 20 片。
按当前样本，`bing-wallpaper` + `wallpaper`（310 张）约需 11–12 波、~230 个 PR。PR 数量按产品
目标接受（"处理全部图片"优先于"减少 PR"）。

### 14.15 终态核对 + 一个"每轮重试"的坑（2026-11-29）

**全仓终态**（`AlanVane/pictures`，1153 张）：

| 目录              | 总数 | 已是我们的产物 | 压不动（负向） | 未处理 |
| ----------------- | ---- | -------------- | -------------- | ------ |
| `icons/`          | 818  | 818            | 0              | 0      |
| `bing-wallpaper/` | 273  | 265            | 0              | 8      |
| `wallpaper/`      | 37   | 34             | 3              | 0      |
| `logo/`           | 25   | 22             | 3              | 0      |

体积：**1494.7MB → 1329.3MB（省 165.4MB，11.1%）**。共 9 波、约 230 个 PR（每波 13–20 个），
每波都做了"逐字节确实变小"抽查（unchanged=0 / bigger=0）。

**那 8 张"未处理"其实是处理过但没收益**：它们 ≥8MP → 走容器通道，容器返回 `error:not_smaller`
（压不动）。旧代码把 `too_large` 一律当作"环境相关、不缓存"，于是**每一轮都重新送去容器**，
终态核对里表现为"pending"。修法：`isDefinitiveSkip(reason, containerTool)` ——
`too_large` + `error:not_smaller` 是确定性结论，写负向缓存；容器故障/未配置/5xx 仍然不缓存。
（真仓这 8 张会在下一次运行后归入"压不动"。）

**结论**：分片、跨片重放、对账、多轮交付、REST 大图通道在真仓上形成了闭环——1153 张里
1145 张有确定结论（1139 产物 + 6 压不动），剩下 8 张只是等下次运行把结论落库。

### 14.16 单图 OOM 不再带走整批（2026-11-29）

**症状**（§14.13 未修项 ②）：`optimize-batch` 里 4 张 7.3MB 高熵 PNG 把 128MB 打满，
workerd 直接杀掉 isolate → run `failed`。**块内 `try/catch` 拦不到 OOM**：OOM 不是 JS 异常，
进程已经没了，那一步里所有图的中间结果一起丢。

**修法（两层，缺一不可）**：

1. **切块按源字节收口**（`planOptimizeUnits`，`OPTIMIZE_UNIT_SOURCE_BYTES = 8MB` + 10 张/块）：
   把"一个步骤最多扛几张"压到 ~2 张 4MB 图；单张就超预算的图独占一块（不丢、不死循环）。
   原夹具 4 × 7.3MB → 4 个单图块。
2. **块级失败 → 单图兜底步骤**：`optimize-batch-{i}` 在编排层用 `try/catch` 包住；块失败后把
   块内每张图重跑成独立步骤 `optimize-image-{i}-{j}`（`STEP_CONFIG.optimizeSingle`，重试 1 次）。
   OOM 只杀那一个 isolate，其余图照常进 PR。**只有错误文本确认是内存墙**
   （`isMemoryLimitError`）才把该图记为跳过；GitHub 5xx / R2 写失败等原样抛——不吞真故障。

**为什么"整块失败"可以安全重跑**：块内每张图都是同一个幂等动作（取 blob → 优化 → 覆盖写同一
R2 key），单图步骤的步名由 `{块序, 图序}` 决定（确定性，无时间戳）；已成功的块结果被 Workflow
记忆化，重放不会重复执行。

**平台语义（已核对官方文档，2026-11-29）**：

- `try/catch` 包住 `step.do` 是 Workflows 官方支持的"步骤失败不连带实例"的方式
  （<https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/#catch-workflow-errors>）；
  失败步会被持久化，重放时**直接重抛，不再执行步体**。
- OOM（1102）没有任何"不可重试"标记 → 引擎按普通失败重试到 `retries.limit`，耗尽后才把错误
  抛给编排层（这也是把 `optimizeBatch`/`optimizeSingle` 的重试次数压低的原因）。
- 跨重放错误只保留 `{name, message}`，**类身份丢失** → 内存墙只能按错误文本判定
  （`isMemoryLimitError`），`instanceof` 只能当优化项，不能当判据。
- 步数预算：Free 1,024 / Paid 10,000 步每实例。兜底只在整块真失败时展开，量级与当轮图片数同级
  （`bing-wallpaper` 那类 1–2 张/片的仓每波只有 20–40 步），远未逼近上限。

**可观测**：内存墙跳过的图**不写缓存**（估算路由落地后可能还能救，见下），两处可见：
① `runs.error`（`out_of_memory: N image(s) skipped: …`，仪表盘）；② **PR body 的
「Not optimized」折叠段**（§2.2 D20）——客户仓库的维护者看得到"哪张、为什么、多大"，
不必登录我们的仪表盘。下一轮仍会重试它。

**代价**：真被内存墙咬住的那张图，每轮仍要付"块级 3 次 + 单图 2 次"的失败尝试（都是秒级被杀）；
这是有意为之——宁可下轮再试，也不把"这台机器现在压不动"写成永久结论（与 §14.15 的
`isDefinitiveSkip` 口径一致）。

**后续（已落地）**：更准的前置判据是"估算解码内存"（`width × height × 4 + 候选缓冲`，
文件头就能读宽高）——源字节只是高熵图的代理指标，**扁平小 PNG 解码后仍可能很大**。§14.21 已把它
实现为 `estimateImageDecodeBytes` + 步级预算（`OPTIMIZE_STEP_DECODE_BUDGET`）；§14.25 又把容器
输运改成裸字节，本节"先撞内存墙再跳过"只剩容器也救不回的情形。

**测试**：`planOptimizeUnits` 的双闸门/超预算独占/顺序保持/参数校验；`isMemoryLimitError`
只认内存墙不误吞其它错误；`pr-shards` 的接线断言钉住 `planOptimizeUnits(`、
`optimize-image-${i}-${j}`、`STEP_CONFIG.optimizeSingle`。

### 14.17 每仓 digest issue：无 PR / 休眠仓的可见性（2026-11-29）

**要解决的问题**：§14.16/D20 把跳过结论写进了 PR body，但"没有 PR"恰恰是最常见的状态——
全仓压不动（`skipped_nochange`）、收益没过阈值、或者仓库最近根本没有新 commit（只有安装 backfill
和每日 schedule 会跑）。这些场景下维护者什么都看不到。

**为什么不是 Check Run**：check 挂在某个 commit 上，休眠仓没人翻 commit = 静默；而 `neutral`
结论本来就不发通知。issue 常驻 Issues 列表，是唯一覆盖"无 PR、无新 commit"的仓库内渠道。
代价是新增 `Issues: read & write` 权限（安装需重新批准一次），以及一套小状态机。

**状态机**（`src/workflow/report.ts` 纯函数 `decideReportAction`）：

| 本轮异常项 | 已有 issue                       | 结论                                       |
| ---------- | -------------------------------- | ------------------------------------------ |
| 无         | 无                               | `none`（一个 API 调用都不发）              |
| 无         | 开着                             | `close`                                    |
| 无         | 已关                             | `none`                                     |
| 有         | 无                               | `create`                                   |
| 有         | 开着、指纹变了                   | `update`                                   |
| 有         | 开着、指纹一致                   | `none`（典型稳态：同一批大图不重复写）     |
| 有         | 已关（我们关的或维护者手动关的） | `update`（正文 + `state=open` 一起 PATCH） |

**指纹**只覆盖**异常集合**（`path + reason` 排序后拼接，再 sha256）与披露截断/扫描截断数；
`not_smaller`、波次延后这类每轮波动的计数**不进指纹**，否则 issue 会被每轮重写。

**找回 issue**：优先用 D1 `repos.report_issue_number`；编号失效（维护者删了 issue）时按固定标题
`ImageBot report: images that could not be optimized` 在 issue 列表里兜底找（跳过带
`pull_request` 字段的条目），找不到才新建 —— 同一标题不会出现第二条。标题与正文的格式见
`renderSkipReportBody`（与 PR body 折叠段共用同一套表格渲染）。

**失败隔离**：上报步骤整体 `try/catch`，GitHub/D1 故障只记日志，绝不让 run 变 `failed`；
步骤本身仍有 2 次重试覆盖网络抖动。

**D1 迁移**（老库需手动执行，`db/schema.sql` 已含新列）：

```sql
ALTER TABLE repos ADD COLUMN report_issue_number INTEGER;
ALTER TABLE repos ADD COLUMN report_issue_state TEXT;   -- open | closed | disabled
ALTER TABLE repos ADD COLUMN report_fingerprint TEXT;
```

**已知限制**：

- 仓库**禁用了 Issues** → `POST /issues` 返回 410，只落日志（该仓这类信息仍只能靠 PR body）；
- 标题兜底只翻前 3 页（300 条）issue，正常一页即命中；
- 有 PR 的 run 里同一批跳过会同时出现在 PR body 和 issue 里——PR 是审阅现场、issue 是常驻状态，
  刻意保留两份。

### 14.18 波次重传：内容已经在 tip 里就不再上传（2026-11-29）

**症状（§14.13 留下的成本坑）**：上一波的 20 片还没合并时，下一轮的片数预算先被重放占满
（`shardBudget = 20 - ceil(replayBytes / 20MB)` → 0；§14.20 起预算 20MB），本轮**不接新图**，只"刷新未合并的 PR"。
旧实现每次刷新都把每一片的内容全量重传一遍（GraphQL `additions` 带 base64 / REST `createBlob`），
`pictures` 实测约 **200MB/轮**——合并节奏越慢，白烧的写入配额越多，且没有任何新交付。

**判据（`shardMatchesTip`，`replay-plan.ts`）**：逐片比对"本片要写的内容"和"目标分支 tip 树"。
只对**纯重放片**（`images.length === 0`）生效——重放条目的 blob sha 已知（`replay.blobSha`），
而新鲜产物的 git blob sha 在提交前算不出来，且成本本来就全在重放上。四条规则：

1. 空 overlay → 不跳（空片没有可省的东西）；
2. 本片每个 `path → sha` 必须在 tip 里存在且一致（否则 tip 是别的产物/原图）；
3. tip 里**其余图片**必须等于 base 里的 sha——tip 还带着上一轮规划残留、或 base 已移动 → 重建；
4. 非图片路径不参与（分支是从 base 建的，非图片文件我们从不写，PR diff 按 merge-base 算）。

命中即整片 `continue`：不投递、不更新 ref、不回填缓存（缓存行本来就来自 tip，重填是幂等废物），
复用 `tip.commitSha` 记入 `committedShards`。

**为什么不折叠成 `skipped_nochange`**：`plannedBranches` 是 cleanup 对账的权威输入，折叠成
`skipped_nochange` 会把它清空 → 对账把"待合并的分支 + 开着的 PR"当成计划外**全部关掉**。
所以稳态仍是 `committed`：零 blob 上传，但按片刷新 PR body（KB 级 PATCH），分支与 PR 原样保留。
顺带修了老问题：`plannedBranches` 原先对 `skipped_*` 直接赋 `[]`，单片成本护栏命中
（只有重放、且与 `imgbot` tip 一致）时同样会误关待合并的 PR——现在 `skipped_*` 沿用 commit 步
算出的计划。

**边界（方向是保守的：只会少跳、不会错跳）**：

- base 移动后，旧 tip 里未被 overlay 覆盖的图片 sha 与新 base 不同 → 判据 3 失败 → 重建；
- tip 树被截断（§9-R10）→ 不判（缺路径无法证明一致）；
- 片里有新图（混合波次）→ 该片照常全量投递，只省纯重放片；
- 扫描上限之外的图片路径不在 `baseTreeMap` 里 → 判据 3 失败 → 重建。

**代价**：重打包那一轮（例如重放按产物字节重切、片数收敛）仍要上传一次；之后稳态零上传。
混合波次里"已一致"的片依旧会走 `open-pr` 的 `findOpenPullByHead` + `updatePullBody`。

**测试**：`shardMatchesTip` 七例（一致/缺路径/sha 不同/tip 残留图片/额外非图片/base 移动/空 overlay）

- `pr-shards` 的接线断言（跳过判定必须先于 `deliverShardViaRest`）。
  **真仓验证（2026-11-30 完成）**：慢合并窗口里 21 片有 **17 片**打印
  `shard imgbot-N content already at tip … skipping upload` 并整片跳过；PR 编号集合、分支数都没变
  （对账没有误关 PR）。残留的"新增图导致片边界漂移"由 §14.22 → §14.24 继续收紧，最终把
  增量波次的重建数从 16/20 压到 **0**。

**为什么不再往前走（2026-11-29 决定：接受现状）**：还有一类重传是"内容与 tip 一致、但 tip 落后于新 base"
时的重建（典型：别的 PR 先合并）。理论上可以跳过，但 PR 会一直显示落后 base，仓库一旦要求
"分支最新"，维护者只能点 Update branch——那会在 `imgbot*` 上落一个人类作者的 commit，直接触发
§2.1 人类改动守卫，后续 run 全部 `aborted_by_human`。用几 MB 换自动化停摆不划算。
而"重建时不传字节"（`createTreeWithShas` 复用已有 blob）受限于 GraphQL 通道强制带内容：
零重传与 Verified 徽章在现有 API 下不能兼得（R1 的例外见 §14.14），故维持"重建走 GraphQL、
带 Verified、按字节重传"。真要再优化，先加 `staleTip` 计数拿数据再谈。

### 14.19 GraphQL 载荷上限实测（2026-11-29）：45MB 硬顶 + 10s 上行超时

**起因**：`pictures` 全仓那一轮有 5 个 PR 没有 Verified 徽章（§14.14 的显式例外）。产物
10.4 / 11.5 / 16.6 / 16.6 / 11.6MB → `deliveryRoute` 判 `rest`。问题是：**这个 10MB 门槛
是自设的**，从来没有实测过 GitHub 侧的上限。

**探针**（`scripts/probe-graphql-limit.mjs`）：建非默认分支（`refs/heads/{default_branch}`
以外 → `src/ingress/events.ts` 直接忽略，不触发 run），按体积升序打
`createCommitOnBranch`，首次失败即停，收尾删分支。

**第一轮结论错了三次，值得记下来**：

1. 本机（Node + curl 都一样）12MB 源 → **499**，且 1MB 源也 499 —— 一度以为是 ~2MB 的
   体积上限。实际是**脚本 bug**：`branch` 字段该写 `repositoryNameWithOwner`，写错时
   GraphQL 把整个 `input` 回显进 `extensions.value`，错误响应本身就巨大。
2. 修正字段后 2.0MB body 过、2.4MB body 499，看着像 ~2.5MB 的天花板。
3. **节流实验推翻体积假设**：2.0MB body @400KB/s（约 5s）→ 200；1.3MB body @110KB/s
   （约 12s）→ 499，且 `size_upload` 只发出 660KB/1.3MB。→ **GitHub 边缘对请求体上传有
   约 10s 的耐心**，超时即掐断（返回 499，`server=github.com`、`content-length: 0`）。

**权威数据必须由 Worker 发送**（生产路径的发送方就是 Worker，本机上行 ~230KB/s 会
系统性地把结论压到 2MB 以下）。用一个一次性 Worker（部署 → 打点 → 删除）测得：

| 源体积 | body   | 结果                                                         |
| ------ | ------ | ------------------------------------------------------------ |
| 1MB    | 1.4MB  | 200，`verified: true`                                        |
| 6MB    | 8.4MB  | 200，`verified: true`                                        |
| 12MB   | 16.8MB | 200，`verified: true`                                        |
| 17MB   | 23.8MB | 200，`verified: true`                                        |
| 22MB   | 30.8MB | 200，`verified: true`                                        |
| 30MB   | 41.9MB | **504**（GitHub 服务端处理超时，可重试区）                   |
| 40MB   | 55.9MB | **`The request payload cannot be larger than 45MB`**         |
| 50MB   | 56MB+  | **Cloudflare 1102**（发送端先撞内存/CPU，GitHub 上限还没到） |

**定案**：

- `GRAPHQL_PRODUCT_CEILING = 20MB`（产物字节）。body ≈ 26.7MB：距 45MB 硬顶 40% 余量、
  避开 42MB 的 504 区；内存峰值 ≈ 3× body ≈ 80MB（base64 串 + JSON string + UTF-8 编码），
  在 128MB 墙以内但需要真仓确认（探针在 ~60MB 时通过 31MB body）。
- `MAX_PR_TOTAL_BYTES = 10MB` ~~**不动**~~ → **2026-11-30 修正（§14.20）**：抬到
  `GRAPHQL_PRODUCT_CEILING`（20MB），切片预算取到产物上限；当时保留 10MB 的理由是"审阅体验"，
  但实测 1.18x 压缩意味着 10MB 源只装 1–2 张图，等于用 PR 数换掉了 15% 的 GraphQL 余量。
  两个常量的分工仍写在 `src/workflow/logic.ts`。
- **fail-open**（`recoverableCommitFailure` + `commitOnBranchWithRetry`）：GraphQL 提交遇
  5xx / 499 / 504 / 413 / 429（含"payload 超限"被包成 502 的情形）→ **内联重试一次**，
  仍失败就降级 REST 通道交付，不判 run failed。语义错误（401/403/404/422）照旧上抛。
  两个提交点（多片循环 + 单 PR 路径）都接线。

**副作用清单**：`deliveryRoute` 默认上限改成 ceiling；`optimize-run` 的提交期重检
（陈旧 `result_size`）同步用 ceiling；`stale-base-guard` 的结构断言从
`createCommitOnBranch(` 换成 `commitOnBranchWithRetry(`（守卫顺序契约不变）。

**未做/待验证**：

- ~~真仓验证：`pictures` 重跑~~ **已完成（2026-11-29）**：27 张 / 20 片全部 GraphQL + Verified、
  0 个 REST，commit 步未 OOM（见本节末尾 16.6MB 档实测）。
- ~~>20MB 单图只能走 REST~~ **已被 §14.23 取代（2026-11-30）**：产物超过 20MB 的图直接跳过并在
  PR 里披露，自签方案不再考虑。
- 探针脚本保留，但**本机只能验证 ≤2MB**（10s 上行超时）；要重定上限必须用 Worker 发送。

**真仓验证（2026-11-29，`AlanVane/org-notes`）**：推一张 11.54MB 的 UHD JPEG（4MP 噪声 +
7 段 60KB COM 填充，保证"默认通道只剥段也严格变小"）→ run `pr_open`、`images_optimized: 1`、
PR #32、产物 **11,404.65KB**（旧口径 >10MB 会判 REST）。该 PR 的 commit `b5039ee`
`verification: {verified: true, reason: "valid"}`，作者 `image-bot-cf[bot]`、committer GitHub
——**大图分片已经不丢 Verified 徽章**。11.1MB 产物（body ≈ 14.9MB）在 commit 步没有踩内存墙。
验证完已关 PR、删 `imgbot` 分支、删夹具与 `.imgbotconfig`、清 `image_cache` 对应行。

> 顺带记两个踩过的坑（不属于产品缺陷，但下次做同类 e2e 会再遇到）：纯噪声 JPEG 在默认
> 通道下是 `not_smaller`（量化/Huffman 都压不动），要造"大而能变小"的夹具得靠**可剥离的
> COM/EXIF 填充**；本机上行 ~300KB/s，REST blob 端点在 30s 左右就 502，11MB 以上的夹具必须
> 借 Worker 边缘上传（临时 worker 用完即删）。

**16.6MB 档真跑（2026-11-29，`AlanVane/pictures` 临时启用）**：把 `repos.enabled` 打开后跑
一波（27 张 / 20 片），**20 个 PR 的 commit 全部 `verified: true`，0 个走 REST**。其中
`#194` / `#197` 的产物是 **16.6MB**（body ≈ 22MB），`#183/#190/#199` 是 10.4 / 11.5 / 11.6MB
——正是 §14.14 那轮"5 个没徽章"的分片，这次全部带回徽章；commit 步也没有踩 128MB 内存墙。
验证后已恢复 `enabled = 0`、删掉触发用的 `.imgbotconfig`。

### 14.20 切片预算抬到 GraphQL 上限（20MB）＋"按压缩比估算"否决（2026-11-30）

**问题**：§14.13 留了一条待办——"按实测压缩比估算产物字节来打包，提交时再按真实字节核对/重切"，
前提是那句"照片压缩比 5–10 倍"。**这个前提是错的**：5–10x 是 mozjpeg/gifsicle 全量重编码的档位，
本管道的默认（非 aggressive）JPEG 只做段剥离 + Huffman 重优化（§14.14 自己已写"UHD 照片产物基本
仍 >10MB"）。

**实测（生产 `image-bot-db`，2026-11-30）**：

| 数据源                                              | 源字节       | 产物字节 | 压缩                      |
| --------------------------------------------------- | ------------ | -------- | ------------------------- |
| `image_cache` / `AlanVane/pictures`（27 张壁纸）    | 190.9MB      | 161.8MB  | **1.18x（省 15%）**       |
| `runs` / `pictures` 近 9 轮                         | 103–190MB/轮 | —        | 每轮省 9–15%（2 轮 0–1%） |
| `image_cache` / `org-notes`（464 条，PNG 夹具为主） | 83.4MB       | 21.1MB   | 3.95x                     |

复现：`wrangler d1 execute image-bot-db --remote --command "SELECT repo, count(*), sum(source_size), sum(result_size) FROM image_cache GROUP BY repo"`

**收益换算**（`bing-wallpaper` 273 张 × 5.3MB，20 片/波）：

| 方案                         | 张/PR | PR 总数 | 波次 |
| ---------------------------- | ----- | ------- | ---- |
| 旧：10MB 源预算              | 1     | ~273    | ~14  |
| 本次：20MB 源预算            | 3     | ~92     | ~5   |
| 估算产物字节（20MB 产物/PR） | 4     | ~62     | ~3.5 |

**结论**：估算相对"直接把预算抬到 ceiling"只多 1.18x（产物 = 0.85 × 源），却要引入
"估算 → 提交时按真实字节重切 → 估计值兜底"三件套，还得把片打满 20MB 产物（commit 步峰值
≈80MB/128MB）。**否决，不改**；§14.13 的这条待办就此关闭。PR 数的理论下限被"每 PR 20MB 产物"
钉住（该仓 ≈62 个 PR），要再往下只能动 `GRAPHQL_PRODUCT_CEILING` 或容器/签名方案。

**改动**：`MAX_PR_TOTAL_BYTES` 10MB → `GRAPHQL_PRODUCT_CEILING`（20MB），
`PR_SOURCE_BYTES_BUDGET = MAX_PR_TOTAL_BYTES`。安全性仍来自"产物 < 源"：20MB 源预算 ⇒ 单片产物
之和 ≤20MB ⇒ 不会因为"装得多"被 `deliveryRoute` 判 REST。测试钉住
`MAX_PR_TOTAL_BYTES === GRAPHQL_PRODUCT_CEILING` 与"5.3MB 源 → 3 张/片"。

**代价 / 未验证**：

- commit 步峰值上移一个档位（body ≈26.7MB → ≈80MB）。§14.19 真跑过 16.6MB 产物 / 22MB body 未
  OOM，20MB 产物是同一档但**没单独跑真仓**；若撞内存墙，回落 15MB（仍 2 张/PR，比 10MB 翻倍）。
- 审阅体验：照片仓 1 张/PR → 3 张/PR；小图仓不受影响（张数先到）。
- 重放片数估算 `ceil(replayBytes / 20MB)` 同步变化（重放本来就是产物字节，口径不变）。
- 本文档 §14.13/§14.14/§14.18 里"10MB 切片"的实测记录是当时的真实口径，一律以本节为准。

**真仓验证（2026-11-30，`AlanVane/pictures`，run `7d3c98a3`）**：推 6 张 5.46MB 夹具
（3MP JPEG + COM 填充；默认通道剥段后 1.04MB，-81%）＋ 既有 25 张未处理壁纸 →
`pr_open`、`images_optimized: 31`、`error: null`，**11 个 PR 全部 GraphQL Verified（0 个
REST 降级）**，commit 步没有踩 128MB 内存墙：

- `#200`（`imgbot`）= 恰好 **3 张夹具**（16.37MB 源）——"3 张/PR"按预期成立；
- `#201` = 3 张夹具 + 1 张 1920×1080 壁纸 = **4 张**（≈19.9MB，贴着 20MB 收口）：字节闸门
  按容量装片，不再"照片 1 张/PR"；
- `#202–#210` 的壁纸片为 **2–5 张/PR**（旧口径 1–2 张）；
- 清理：关 11 个 PR、删 11 个 `imgbot*` 分支、删夹具（main `4066e056`）、删本轮缓存行、
  `repos.enabled = 0`；本轮无跳过 → 未写 digest issue。

> 观察：上一波关掉（未合并）的 PR 里的图会重新变成"未处理"候选——本次 25 张壁纸就是
> 这样被重新优化的。这是"没合并 = 没交付"的正确语义，不是回退。

### 14.21 解码内存闸门（2026-11-30，关闭 §14.16 ①）

**问题**：旧守卫只看**面积**（>8MP）和**体积**（>15MB），但 128MB 隔离内存吃的是
"解码后的每像素字节 **＋ 工具链工作集**"。两种图会漏过去：16-bit PNG（解码缓冲翻倍）、
以及任何走 oxipng 的大 PNG（见下）。

**模型**：`峰值 ≈ 宽 × 高 × (3×4 + max(0, 源每像素字节 − 4) + 额外工作集)`

| 路径                        | 每像素峰值                   | 等价内联上限                      |
| --------------------------- | ---------------------------- | --------------------------------- |
| JPEG / GIF / 无额外工作集   | 12 B                         | 8.0MP（与旧像素墙**逐像素等价**） |
| PNG 8-bit                   | 12 + **24（oxipng）** = 36 B | **2.66MP**                        |
| PNG 16-bit（`colorType 6`） | 16 + 24 = 40 B               | 2.4MP                             |

**oxipng 的 24 B/px 是实测**（`tests/tmp` 相位剖析，本地 Node）：

| 阶段       | 耗时         | RSS                        |
| ---------- | ------------ | -------------------------- |
| chunk 剥离 | 0ms          | 不变                       |
| **oxipng** | **13,269ms** | 98MB → 257MB（**Δ159MB**） |
| decode     | 90ms         | +52MB                      |
| encode     | 68ms         | +5MB                       |

它比整条 codec 管线还重——这就是旧 8MP 墙对 PNG 一直不安全的原因。

**真仓验收（2026-11-30，`AlanVane/pictures`，run `6d2e6c9f`，版本 `bf14e49c`）**：
两张 3600×1800 夹具（16-bit RGBA 678KB / 8-bit RGBA 939KB，各含 300KB tEXt）：

| 夹具                            | 判定               | 结果                                                        |
| ------------------------------- | ------------------ | ----------------------------------------------------------- |
| `wide16.png`（40 B/px ≈ 249MB） | `too_large` → 容器 | 694,181 → **349,784（−49.6%）**，正向缓存行，PR 里可见      |
| `wide8.png`（36 B/px ≈ 233MB）  | 修前放行 → **OOM** | 批量步与单图兜底步各挂一次，`runs.error` 记 `out_of_memory` |

`wide8` 的 OOM 是**既有缺陷**（旧 8MP 墙同样放行），本次验收把它测出来了；36 B/px 落地后
同一张图改走容器。

**实现**（`src/optimize/{dispatch,png}.ts`）：

- `readPngHeader` 从 IHDR 读 `bitDepth`/`colorType`，`PNG_CHANNELS` 换算源每像素字节；
  JPEG 记 3、GIF 记 1；**读不到头部 → 不拦**（维持原行为，不因嗅探失败误杀）。
- `pipelineBytesPerPixel` 单独表达工具链工作集（PNG 记 24），不与"源数据宽度"混在一起。
- 超预算仍是 `too_large`——**不是跳过**：编排层把 `too_large` 转给容器通道
  （`src/container/oversize-client.ts` 的 `optimizeViaContainer`，单张 ≤24MB，§14.25）；
  容器压不动才落 `error:not_smaller` 并进负向缓存。

**代价（已接受的取舍）**：PNG 内联上限从 8MP 降到 2.66MP。1920×1080 截图仍内联（75MB）；
**2560×1440 及以上转容器**——包括本仓 2000×1500 的标准夹具。文档站/设计稿站的大截图会走
0.5 vCPU 的容器、当前逐张串行，run 变长、按实例时间计费。换来的是 3MP+ PNG 不再有 OOM 可能，
且压缩率与内联同档（容器 `optipng -o2` vs wasm oxipng，实测 ±15%，见下）。

**测试**：8-bit / 16-bit 边界、PNG 36 B/px 的三个尺寸档（2.07MP 内联、3.7MP 与 6.48MP 转容器）、
81MP 头部。夹具拆分：`shot-small.png`（1000×750，0.75MP）承接内联编解码契约，
`shot.png`（2000×1500，3MP）只用于尺寸/结构断言与 bench。

**容器 optipng vs 内联 oxipng（2026-11-30，run `6a575d6e`，同一批夹具两边跑）**：

| 夹具                              | 源        | 只剥 chunk         | 内联 oxipng         | 容器 optipng            | 容器相对内联 |
| --------------------------------- | --------- | ------------------ | ------------------- | ----------------------- | ------------ |
| `wide8.png`（8-bit，6.48MP 渐变） | 962,011   | 654,791（−31.9%）  | 454,179（−52.8%）   | **390,589（−59.4%）**   | **小 14.0%** |
| `photo3mp.png`（3MP 照片转 PNG）  | 7,785,774 | 7,478,554（−3.9%） | 4,397,431（−43.5%） | **4,773,840（−38.7%）** | **大 8.6%**  |

- **同档，但不相等**：渐变图上容器更狠（C zlib + `optipng -o2` 的过滤搜索），照片上内联 wasm oxipng 更狠。
  差异来自 deflate 实现与过滤策略，不是闸门模型错误。
- 对内容重的 PNG，收益主要来自"**有没有重编码**"（照片：只剥 chunk −3.9% vs 重编码 −39~44%），而不是哪家实现。
- 容器单张耗时：7.4MB / 3MP 那条批量步 **14s**（含冷启动），6.48MP 那条 **19s**（同批还带了 2 张 JPEG）。
  都在步骤的 10 分钟预算内，但确实比内联（2.6s / 8.5s）慢一个量级。

**步骤级解码预算（2026-12-01，设计师场景）**：

- **症状**：10 张 800KB 的 8MP 扁平 PNG（合计正好 8MB 源字节）会被 `planOptimizeUnits` 放进
  **同一步**，解压后 260MB+，整步 OOM。设计师导出的"大画布、低细节"PNG 正是这种形态——源字节
  这个代理指标在这里判错得最离谱。
- **做法**：批次步骤先一次性取下本块 blob（块本身 ≤8MB 源字节，不会因此变大），用
  `estimateImageDecodeBytes`（复用头部解析 + `estimatePeakDecodeBytes`，含 oxipng 的 24 B/px）
  逐个估算，再由 `splitByDecodeBudget` 按**原顺序**切出 `head`（累计 ≤96MB）与 `leftovers`。
  `leftovers` 以确定性步骤名 `optimize-batch-{i}-r{k}` 插回队列继续跑（不丢、不重排）。
- **首张就超预算**时让它独占这一步——否则 leftovers 会原样回插、死循环；这一张仍由单图守卫
  与兜底逻辑裁决。
- **未知估算按满额计**：`estimateImageDecodeBytes` 返回 `null`（读不到文件头 / 不认识的格式）
  的条目直接独占一步。真仓验收时同轮另一个批次（`optimize-batch-24`）仍 OOM，最可能的形态就是
  "一批头部读不出来的图被当成免费"——按 0 计等于把闸门关掉，按满额计才是保守方向。
- **不做头探针预扫**：扫描期拿不到 blob，为读头部额外下载一遍不划算。代价只有 leftovers 在
  下一步重新下载（每张一次小块请求）。
- **不变式**：单步累计估算 ≤96MB（单张超时独占）；顺序保持；`planOptimizeUnits` 的源字节/张数
  上限、单图兜底步、`isMemoryLimitError` 判定全部保留。`OPTIMIZE_STEP_DECODE_BUDGET = 96MB`
  与 `MAX_INLINE_DECODE_BYTES` 同量级：JPEG 仍约 3 张/步（与今天一致），设计师那类 PNG 变成
  1 张/步（今天会炸）。

**没做/待验证**：

- ~~1/2/4-bit PNG 仍按 1 B/px 保守计，没有利用"源更窄"的余量——保守方向，不动。~~
  已实测（§14.26）：保守度 1-bit ≈1.5–1.6×、2-bit ≈1.2×、4-bit ≈1.1×、8-bit ≈1.0×；
  折扣收益只落在 1-bit，维持现状。同一轮 Node 侧还看到 3/4 通道反被低估 1.3–1.7×，
  但真仓复测未复现（§14.26 ②）。

### 14.22 扫描期与提交期共用一份分片计划（2026-11-30）

**症状（§14.18 真仓验收时抓到）**：慢合并窗口里连跑两轮（15 个 PR 全不合并），每轮都有
5–6 张图被"优化完再丢弃"。run `84c18e47` 的日志同时出现：

```
wave 1 — 1089 images (69 shards) deferred to a later run
commit deferred 6 fresh results past the shard cap (they will be re-optimized next run)
```

核对 `image_cache`：那 6 张（`Itaimbezinho` / `JTNPMilkyWay` / `JapanCrane` / `JinliStreet` /
`KagamiMirror` / `Kinkakuji`）**一行都没写** —— 没交付、没缓存，下一轮重新优化、再被裁一次。

**根因一：两套口径。**

| 阶段                 | 口径                                                              |
| -------------------- | ----------------------------------------------------------------- |
| 扫描（`planWave`）   | `shardBudget = 20 − ceil(replayBytes / 20MB)`，把剩下的片位给新图 |
| 提交（`trimShards`） | 按**实际合片数**裁，重放与新图按路径混排                          |

重放 48 张的产物字节只算出 8 片预算，实际混排后却是 17 个重放片 + 4 个新图片 = 21 片，
于是尾部新图整片被延后——**优化已经发生，结果被扔掉**。

**第一版修法与它为什么不够**：改为"把重放和新图放进同一份 `planPrShards`，只取前 20 片里的
新图"（PR #25）。真仓复跑（run `0373477b`）**仍然**只交付了 14 张里的 6 张：

- 扫描期那份计划里有 1104 张待处理图，重放被稀释到前 20 片之内；
- 提交期只有 14 张新图 + 49 张重放，却重新排成 **23 片**——因为**重放属于已经开着的 PR，
  超出片数上限也照样提交**，它们把扫描期选中的新图挤出了 20 片；
- `trimShards` 于是又丢掉尾部 8 张（`HuntsMesa` / `IPBDMom` / `IsolaBella` / `Itaimbezinho` /
  `JTNPMilkyWay` / `JapanCrane` / `JinliStreet` / `KagamiMirror`），`image_cache` 停在 55 行。

**根因二**：白丢的判据必须是**提交期那份计划本身**，而不是"扫描期前 20 片"。扫描期的片序
包含大量本轮不会交付的待处理图，片边界与提交期不一致。

**最终修法（`planDeliverableWave`）**：直接把"**全部重放 + 候选新图**"按提交期同样的贪心
规则打包，再从**尾部**丢掉新图，直到合片数 ≤ `MAX_PR_SHARDS`。

- 重放永远保留（丢它们是数据回退），所以重放本身就超上限时，返回 0 张新图——这一轮只刷新 PR。
- 丢尾部新图：路径序稳定，每轮丢的是同一批邻居，不会来回抖动。
- 不变式：提交期列表 = 选中的新图 + 全部重放（优化失败只会更短），按同一规则重切后必然
  ≤ 20 片 ⇒ `trimShards` 再也找不到可丢的新图（保留为兜底）。

**验证**（`tests/pr-shards.test.ts`）：重放占满 20 片 → 0 张新图；重放占 10 片 → 只取能装下的
部分；装得下 → 全取；外加一条**回归用例**还原 run `0373477b` 的构图（15 张 11MB 重放在路径
之后 + 40 张 5MB 新图在前），断言"选中的新图 + 全部重放"重切后 ≤ 20 片。接线断言从
`planWave(` 换成 `planDeliverableWave(`。

**真仓复跑（2026-11-30）**：见下一节。

**真仓复跑（2026-11-30，部署版本 `42b4b594`）**：

| 窗口 | 构图                                               | run        | 结果                                                        |
| ---- | -------------------------------------------------- | ---------- | ----------------------------------------------------------- |
| A    | 26 张重放接近占满片位 + 1098 张待处理              | `e43f17ae` | `images_optimized: 0`；`image_cache` 55 → 55；PR 数 20 → 20 |
| B    | 关掉 10 个 PR 并删掉它们的缓存行（重放降到 26 张） | `b1635114` | `images_optimized: 26`；`image_cache` **26 → 52（+26）**    |

不变式 **`rows_after − rows_before == images_optimized`** 在两个窗口都成立。修复前同一构图是
"14 张优化、+6 张落库"，8 张白烧。

- 窗口 A 说明"重放占满时一张都不优化、只刷新 PR"这条分支在真仓生效；
- 窗口 B 说明"装得下的新图仍然照常交付"，不是把优化整体关掉。

### 14.23 产物 >20MB 的图不再交付（2026-11-30）

**决定**：优化后仍 >20MB 的图**不交付**——判 `product_too_large`、写负向缓存、在 PR body 的
"Not optimized" 段落披露（`stays above 20 MB after optimization (over the signed-commit limit)`），
public docs 写明。**不做自签方案**。

**为什么可以不做**：这类图稀有（`pictures` 1153 张里产物最大 17.4MB，>20MB 一次都没出现）；
为它维护一条无徽章的 REST 旁路，成本（第二条交付通道 + 无签名 + 额外测试面）远大于收益。
R1"一律 Verified"从此没有例外。

**行为变化**：

|                               | 旧（§14.14/§14.19）              | 新                                                           |
| ----------------------------- | -------------------------------- | ------------------------------------------------------------ |
| 单张产物 >20MB                | 走 REST 交付（无 Verified 徽章） | 跳过 + PR 披露 + 负向缓存                                    |
| `deliveryRoute` 按大小转 REST | 可达                             | **不可达**（20MB 源预算 ⇒ 产物和 <20MB；单张超大图已被跳过） |
| REST 通道                     | 大图 + fail-open 兜底            | 只剩 GraphQL 故障时的 fail-open（§14.19）                    |

**实现**：`DeliverySkipReason = "out_of_memory" | "product_too_large"`；`skipOverSignedCeiling()`
在内联产物与容器救回产物**两条路径之后**判定；`isDefinitiveSkip("product_too_large") === true`
（同一源 + 同一工具链 ⇒ 同一产物，缓存后不再每轮重压）。

**测试**：`isDefinitiveSkip` 新增一例；模板测试钉住披露文案（`tests/templates.test.ts`）。

**文档**：`README.md`、`docs/marketplace-listing.md`、`public/docs/index.html` 同步；后者新增一段
说明"产物 >20MB 不交付、也不会重试"。

**没做**：没有真仓夹具（构造一张"压完仍 >20MB 且能被默认通道接受"的图成本高）；判定逻辑是纯
数值比较 + 一条负向缓存写入，已由单测覆盖。

### 14.24 增量波次的片级抖动与粘性绑定（2026-11-30）

**实测**：慢合并窗口（20 个 PR 全不合并）里只新增 6 张图，重跑一轮后 **20 个 PR 里有 16 个
head 变了**。PR 编号集合与分支数都没变（对账正确，§14.18），但内容的 16/20 片被重建。

**机制**：分片按路径序贪心装片。插入几张新图会挪动其后所有片的边界 → 这些片"内容与 tip
一致"的判定失效 → §14.18 的整片跳过不再生效，GraphQL `additions` 必须把该片每个文件（含重放）
的 base64 重传一遍。按 pictures（1153 张、产物 3–17MB）粗算 **~100MB/轮**。

**范围**：只在"有新增图"的波次发生。纯刷新轮（无新图）仍能 17/21 片跳过（§14.18 实测）。

```text
改动前：每轮把箱子全倒出来重装
  第 1 轮   100 张原图 → 按路径序装 20 片 → 20 个 PR（分支 = base + 本片产物）
  第 2 轮   新增 6 张 → 106 张重新排队
            片1 [a b d]   片2 [c e new1]   片3 [f new2 new3]  …
            成员变了 ⇒ 每片都要重传（GraphQL 必须带上该片每个文件的内容）
            ⇒ 16/20 片重建，约 100MB，一张新图都没多

改动后：给每片贴固定标签
  第 2 轮   老片成员锁死，新图只开新片
            片1 [a b c]            ← 一个字节没变 ⇒ 整片跳过
            片21 [new1 … new4]     ← 只传这几张
            片22 [new5 new6]
```

> 读图要点：搬迁成本不取决于"改了多少"，而取决于"有多少片的内容变了"。粘性绑定把
> 这个数字从"几乎全部"压到"只有新片"

**决定：粘性绑定（不持久化成员）。** 重放**固定留在它产物所在的分支**上，新图只进新分支。

- 成员归属来自 GitHub 权威事实（tip 树 + `proven` 判据），不需要新表、没有迁移、没有"D1 与
  仓库现实漂移"的失效面；`resolveReplays` 顺手返回命中 tip 的分支名即可（多 tip 命中取分支名最小者，
  保证确定性）。
- 已有片的内容因此不变 → `shardMatchesTip` 继续命中 → 0 字节重传；新图各自成新片上传。
- **片数口径不变**：单轮**总片数** ≤ 20（重放片可能超出，那是既有"宁可多开一片"的宽容）。
  因此当 20 个片都已占满时，新图仍会延后到下一轮——这是有意的：这一轮的价值是 **0 重传**，
  而不是多交付几张。
- 兜底：tip 树被截断时回退到"全量重打包"（今天的行为）；分片结果必须对输入顺序不敏感。

**不做**：D1 成员表（bootstrap 本身就是从 tip 推导，剩下的是纯负债）；在 tip 上做增量 commit
（会破坏 D5"base + 单 commit"与提交模板契约）；片的装箱平衡/重命名（碎片交给"合并后重打包"回收）。

**实现**：`resolveReplays` 返回命中 tip 的分支（多 tip 命中取分支名最小者）；`planFreshShards`
只给新图排片；`assembleStickyShards` 按分支分组重放、新图从空闲 `shardBranch(i)` 里取名。
scan 期把 `imgbot*` 分支快照写进 step 结果，**提交期用同一份快照分配片位**——步骤重试
（例如 commit 步 OOM）必须得到同一份计划，否则会把已优化的新图挤成"延后"。

**真仓验证（2026-11-30，部署 `c66a6d16` / `72b411a0`）**：

| 场景                               | 结果                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 20 个开放片 + 6 张新图（每片已满） | 新图延后、**旧片 0 变动**（旧实现 16/20 重建）                                                                      |
| 8 个开放片 + 30 张新图             | **8/8 旧片 head 完全不变**，新图进 `imgbot-9…`；`sticky plan — 10 shards (22 replays, 30 fresh, 27 fresh deferred)` |
| 10 个开放片 + 21 张新图            | **10/10 旧片 head 不变**，PR 10 → 20                                                                                |

**踩到的坑（已修，值得记）**：第一版把"`deferredFresh > 0`"当成回退信号 → 实际上重放占满
片位是常态，回退会把所有旧片重排一遍（实测 8 个旧片有 5 个 head 变了）。第二版修掉回退，
但 `branchesInUse` 取自**本轮 tips**：commit 步 OOM 重试时，第一次尝试新建的分支改变了快照，
重排后把 5 张已优化的图挤成"延后"（`images_optimized: 30` 但只落库 25）。改成用扫描期快照后，
重试与首次计划一致。

**已知边界**：`image_cache` 的陈旧行会被重放解析删掉（`staleReplays`），所以
`rows_after − rows_before == images_optimized` 只在没有陈旧行时成立；有陈旧行时是
`− stale + optimized`。

### 14.25 容器通道改裸字节传输（2026-12-01）

**症状**：步骤级解码预算落地后，真仓仍在**单张图**上 OOM。run `11071b1a`（`AlanVane/pictures`，
版本带临时日志）的 `optimize-batch-21`：`entries=1 estMB=[186] head=0`——独占一步、仍被
`Error: Worker exceeded memory limit.` 杀掉（首试 3s），重试 9s 成功：

| 步骤                | 首试         | 重试                                                           |
| ------------------- | ------------ | -------------------------------------------------------------- |
| `optimize-batch-21` | ❌ OOM（3s） | ✅ 9s，`CharlestonAzaleas…UHD.jpg` 14,984,181 → **12,175,129** |
| `commit-1`          | ❌ OOM（5s） | ✅ 4 分钟，49 张 / 全片 GraphQL                                |

**根因（optimize-batch）**：这张图 14.98MB（<15MB 体积墙）、解码估算 186MB（>96MB 闸门）→
`too_large` → 容器通道。**闸门是对的，输运协议是错的**：旧协议
`{path, bytes: base64}` 在 Worker 里让同一张图同时驻留五份——

```text
原字节 15MB + binary string 15MB + base64 20MB + JSON string 20MB + UTF-8 编码 20MB ≈ 90MB
（+ 基线 ≈ 20–30MB ⇒ 128MB 墙）
```

这也解释了为什么调步骤解码预算无效：预算管"几张一起跑"，而这里是单张转输的固定开销。

**改法**：`POST /optimize?path=…&aggressive=0|1`，请求体/响应体都是**裸字节**
（`application/octet-stream`），工具名走 `x-imgbot-tool` 响应头。峰值从 ≈5× 输入降到 ≈2×。

- 客户端（`src/container/oversize-client.ts`）不再 base64/JSON；先用 `content-length` 判
  "无收益/原样回传"，命中就不把整份 body 读进内存。
- 容器（`container/server.mjs`）**保留旧 JSON 分支**：只为部署窗口内镜像与 Worker 版本不一致时
  不误杀；新 Worker 只发裸字节。工具名进响应头前做 ASCII 清洗（`error:<stderr>` 可能带怪字符）。
- 上限 40MB → **24MB**（`src/container/limits.ts`）：2× 输入 + 基线要落在 128MB 内；24MB 以上的
  照片产物几乎必然 >20MB（§14.23 反正丢弃），真仓实测最大源文件也只有 21.3MB。

**代价**：源文件 24–40MB 的图不再进容器（照片类会被 §14.23 丢掉，损失可忽略；aggressive 模式
下本可压到 5MB 的 30MB 照片是唯一受损形态）。

**未验证 / 下一步**：

- 真仓复跑：`optMB=[186]` 那张图（`pictures` 的 UHD 壁纸）应在 `optimize-batch-*` 里**首试即过**。
- `commit-1` 的 OOM 是**另一处**（提交拼载荷：additions base64 + JSON string + UTF-8 编码，
  20MB 产物片 ≈ 3×27MB）。首试 OOM、重试成功，暂未定位到具体片；`[commit-payload]` 日志
  （版本 `7f510b6c`）那条 run 没走到 commit。下一步：把日志改成**实际读出字节**（而不是缓存行
  的 `result_size`）+ 记录最大单文件，再决定是"降片预算到 15MB"还是"提交时逐片释放"。

**真仓验收（2026-12-01，部署 `0bcfd4f1`，run `dd12a660`，`AlanVane/pictures` 全量重跑）**：

| 观察点                 | 结果                                                                   |
| ---------------------- | ---------------------------------------------------------------------- |
| `optimize-batch-*` OOM | **0 次**（对照：修前 `optimize-batch-21` 首试必挂）                    |
| 容器实际处理量         | 31 张，全部 `jpegtran`，含 `CharlestonAzaleas…UHD.jpg` **14MB → 12MB** |
| 结果                   | `pr_open`，49 张，PR #424，bytes 320.7MB → 272.5MB                     |
| `commit-1` OOM         | **仍在**（首试 39s 被杀，重试 4 分钟成功）                             |

结论：容器通道的 OOM 确实由 base64/JSON 五份拷贝造成，裸字节传输 + 24MB 上限把它关掉了。

**commit 步：分片投递改成每片一个步骤（2026-12-01）**

`commit-1` 的 OOM 不是单张图，而是**一个步骤里连建 20 片载荷**：每片 = additions(base64)

- `JSON.stringify` 的 body + fetch 的 UTF-8 编码 ≈ 3×27MB；片与片之间的堆垃圾回收跟不上，
  真仓在**第 4 片左右**（39s）撞墙。重试能过只是因为那次 GC 时机不同——不可依赖的余量，而且
  `commit` 只给 3 次重试（20 片、每试约 3–6 片时不够用）。

改法沿用本项目既有的"步级隔离"套路（§14.16：OOM 杀掉的是 isolate，只有步级隔离能兜住）：

- `commit` 步现在**只算计划**：分片、哪些纯重放片"内容已在 tip"（`shardMatchesTip`）、
  终态判定（守卫/阈值/单片旧路径）。产出 `{status:"sharded", shards[], branches, baseSha}`，
  只含可序列化元数据（文件字节从不进 step 结果，§5.3）。
- 外层逐片 `step.do("commit-shard-{i}")`，每片一个全新 isolate；步骤体是模块级
  `deliverShard()`（GraphQL 载荷 → 暂存分支 → force 落地 → 回填缓存，含 §14.19 fail-open）。
- 幂等不变：暂存分支仍按 run + 片号唯一，每次尝试先 force 回 base；`expectedHeadOid` 钉 base。
  重跑时已完成的片走步骤缓存，不会重复提交。
- 结构契约（`tests/stale-base-guard.test.ts`）改成断言"守卫在 `commit` 步内、且先于把分片计划
  交出去"，另加一条断言守住投递体里的 `commitOnBranchWithRetry` / `updateRef` / fail-open。

**真仓验收（2026-12-01，部署 `ab55cb39`，run `d7fd9483`，`pictures` 再全量重跑）**：

| 观察点           | 结果                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `commit-1`       | **2 秒**完成，只返回 `{status:"sharded"}` 计划（对照：修前 39s 被杀）                                               |
| `commit-shard-*` | 20 片各一次成功，单片 10–14s                                                                                        |
| 唯一 OOM         | `commit-shard-3`（`imgbot-4`，14MB / 3 文件 / 最大 8MB）首试 3s 被杀 → 30s 后重试 10s 成功                          |
| 收口             | `pr_open`、`images_optimized: 49`、`image_cache` **+49 行（全正向）**、20 个 PR，GraphQL commit 全 `verified: true` |

结论：整步重算 20 片的 OOM 没了，失败半径缩到单片、且自动重试即过。**残留**：单片在"热"
isolate 里偶发首试 OOM（两次真仓都落在同一片 `imgbot-4`，重试必过）——怀疑是 step 间共享
isolate 里 V8 没在 128MB 墙前触发 GC；已把 `commitShard` 重试提到 4 次，并把 `toBase64`
改成 3 字节对齐分块（17MB 单文件片少一份 17MB 拷贝）。要根治只剩"把 GraphQL body 做成
流式请求体"或"降 `GRAPHQL_PRODUCT_CEILING`"，都还没做。

**第三轮：最终部署版本 + 小图多文件仓（2026-12-01，workflow 版本 `339165d0` = worker `226096d0`）**

| run                                        | 构图                               | 路径                                       | 结果                                                                          |
| ------------------------------------------ | ---------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------- |
| `d55b1d8f`（`org-notes`，40 张 27KB 夹具） | `sticky plan — 1 shard (40 fresh)` | **legacy 单提交路径**（1 片且是 `imgbot`） | 0 OOM，26s；PR #33 含 40 文件、commit `verified: true`；1.09MB → 92KB（−91%） |
| `7dbc0417` 触发的清理轮                    | 无新图                             | `skipped_nochange`                         | 0 OOM                                                                         |
| `425fca87`（`wallpapers`，12 张 / 3 片）   | 分片路径                           | `commit-shard-0/1/2`                       | `commit-shard-2` 首试 8s OOM → 重试 49s 过（同 §14.25 的残留）                |
| `dc77160c`（`wallpapers`，纯重放 2 片）    | 分片路径                           | `commit-shard-0/1`                         | 0 OOM                                                                         |
| `09fd5058`（`wallpapers`，无事可做）       | —                                  | 计划步直接 `skipped_nochange`              | 0 OOM                                                                         |

结论：最终部署版本在**两条提交路径**（legacy 单提交 / 分片）上都跑通；"40 个小文件一片"的
载荷形状没有 OOM（40 × 27KB 的 base64 远小于照片片）。

**测试仓现状（2026-12-01 起）**：`AlanVane/pictures` 已转私有并从 App installation 移除
（installation 182631252 现在只覆盖 `AlanVane/org-notes`），所以"20 片 / 重放占满片位"的
稳态场景**暂时没有可复现的仓**；`Alanpally/wallpapers` 是用户的真实仓（已在跑，最多 3 片），
不适合做破坏性实验。夹具与缓存行已清理（`org-notes` 回到 464 行）。

**第四轮：GraphQL 请求体流式化（2026-12-01，部署 `2a0164bf`）**

动机：前三轮里"单片首试偶发 OOM"共 3 次（`pictures` 的 `imgbot-4` 两次、`wallpapers` 的
`commit-shard-2` 一次），重试必过。根因是同一片载荷被物化三份（additions 的 base64 数组 +
`JSON.stringify` 串 + fetch 的 UTF-8 编码）≈ 85MB，加上基线就贴着墙。

改法：`createCommitOnBranch` 接受**懒加载** addition（`{path, load}`）；只要有一条是懒加载，
请求体就用 `ReadableStream` 拼——JSON 框架 + 每条文件现场取字节、按 3 字节对齐分块吐 base64，
一次只有一张的原始字节驻留。全 base64 的旧调用方仍走原 JSON 路径（零行为变化）。
预算与日志改用记账字节，陈旧行造成实际偏大时由 GitHub 的 45MB 硬顶 + REST fail-open 兜底；
重放 blob 改为在拼体时**串行**取用（代价：200 张重放/片从 ~5s 变 ~40s，仍在步骤 10 分钟内）。

**真仓验收（`AlanVane/pictures`，两轮连跑）**：

| run        | 构图                                | 结果                                                                                                                                                                                                                                     |
| ---------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `c9c6c22b` | 清空缓存全量                        | 72 步、20 个 `commit-shard-*`、**0 OOM、0 次失败尝试**（含前两轮必挂的 `imgbot-4`，14MB/3 文件）；`pr_open` 49 张 / 20 PR；日志确认 `… (max 8MB, streamed)`                                                                              |
| `a7fd9b82` | 紧接着的稳态轮（20 片全被重放占满） | `sticky plan — 20 shards (49 replays, 0 fresh)`；20 片全部 `content already at tip … skipping upload`（`unchangedCommitSha` 路径）→ **0 个 commit-shard 步骤、0 字节重传**；`images_optimized: 0`、`image_cache` 保持 49 行、PR 照旧刷新 |

这两轮之后测试仓已复位（0 PR / 0 分支 / 0 缓存行 / `enabled = 0`）。

### 14.26 低色深与通道数的实测：36 B/px 保守在哪、低估在哪（2026-12-01）

**问题**：§14.21 的模型对不同 PNG 只给两个系数（8-bit 36 B/px、16-bit 40 B/px），
`bitDepth` 1/2/4 一律按 1 B/px 计（`dispatch.ts` 的 `depth = bitDepth === 16 ? 2 : 1`），
脚注写"保守方向，不动"但没量过保守多少；`colorType` 换算出的通道数只进"源每像素字节"
一项，而该项被 `max(RGBA=4, …)` 封底——**1/2/3 通道实际都算 0**，4 通道也是 0。
也就是说：模型对所有非 16-bit PNG 给出同一个 36 B/px，通道数完全没生效。

**方法**（一次性实验，脚本未入库）：

- 手写最小 PNG 编码器精确控制 IHDR（sharp/libvips 会隐式提升位深/色型，不能用）；
- 素材 `tests/fixtures/photo.jpg` → 灰度 → Floyd–Steinberg 抖动到目标位深（低色深的
  **最坏情况**：源数据高熵，oxipng 的候选缓冲压不下去）；另做 8-bit 灰度/RGB/RGBA/16-bit 对照；
- 每个用例独立进程，读 `/proc/self/status` 的 `VmHWM` 增量（与 §14.21 的 24 B/px 同口径，
  该口径本身包含 wasm heap 只增不减的部分）；
- "全路径" = `optimizeImage` 的内联候选序列：chunk 剥离 → oxipng → decode 校验 → encode。
  关键用例再用真实 `optimizeImage` 复核，两条方法差 <1%（见 ②）。

#### ① 低色深：保守成立，但余量随位深快速衰减

4.0MP（2309×1732），灰度；同尺寸调色板与灰度相差 <5%（仅 1-bit 例外：+9%）：

| 位深  | oxipng Δ | 全路径 Δ  | 全路径 B/px | 相对 36 B/px      |
| ----- | -------- | --------- | ----------- | ----------------- |
| 1-bit | 36–39MB  | 84–92MB   | 22–24       | **高估 1.5–1.6×** |
| 2-bit | 39–40MB  | 113–116MB | 30–31       | 高估 1.2×         |
| 4-bit | 49–50MB  | 121–127MB | 32–33       | 高估 1.1×         |
| 8-bit | 50–56MB  | 143–150MB | 37–39       | ≈1.0（模型边界）  |

规模效应：同为 1-bit 抖动的 8.29MP 全路径 160.9MB（20.3 B/px）——固定开销（~10–20MB：
deflate 状态 + wasm 堆页）摊薄后每像素成本更低，所以上表 4MP 的 B/px 在偏保守的一侧。

**为什么不是线性的 1/8**：oxipng 的工作集不跟"源打包字节"走——4MP 灰度从 1-bit 到 8-bit，
oxipng 增量只涨 1.4×（36→50MB），因为它按**展开后的 8-bit 扫描线**做过滤/zlib 试探；
真正随位深变化的另一半在 jsquash 的 encode 校验侧（1-bit 抖动图被判成调色板输出，
工作集小；8-bit 照片输出大）。

**结论**：要给折扣就得按位深分三档，而收益几乎全在 1-bit（内联上限 2.66MP → 4MP；
4MP 全路径 Node 测 84MB 灰度 / 92MB 调色板）。**维持现状**——真仓复测（②）表明 36 B/px
的边界本身是安全的，而 1-bit 的余量只对这一类成立，不值得给闸门多加一个维度。

#### ② 通道数在 Node 侧看起来被低估，真仓没有复现

8-bit、高熵照片内容（同一张图转不同色型），模型给的都是 36 B/px：

| 色型                                  | 像素   | oxipng Δ | 全路径 Δ    | 全路径 B/px | 相对模型       |
| ------------------------------------- | ------ | -------- | ----------- | ----------- | -------------- |
| 8-bit 调色板（256 色，pngquant 形态） | 4.0MP  | 49.5MB   | 148.0MB     | 38.8        | ≈1.0           |
| 8-bit 灰度                            | 4.0MP  | 50–56MB  | 143–150MB   | 37–39       | ≈1.0           |
| 8-bit RGB                             | 4.0MP  | 89.2MB   | 183.9MB     | **48.2**    | 低估 1.34×     |
| 8-bit RGBA                            | 2.61MP | —        | **148.9MB** | **59.9**    | **低估 1.67×** |
| 16-bit RGBA                           | 6.48MP | 197.5MB  | 327.3MB     | 53.0        | 低估 1.33×     |

RGBA 那一行是**真实 `optimizeImage` 在 Node 里的实测**（含候选再解码校验）；同一张图的
3MP 手工全路径 171.6MB = 60.0 B/px，两条方法互证。**但这些数只是 Node 侧数字。**

**真仓判定（2026-12-01，`AlanVane/org-notes`，run `6bf62866`，部署版本与 HEAD 的
`dispatch.ts` 一致）**：把上表那类图（2.61MP 8-bit RGBA、照片内容、6,113,274B）推到默认
分支——闸门估 89.5MB → **内联**（没转容器），`optimize-batch-0-1` **7 秒成功**，
6,113,274 → 3,450,532（−43.5%），**0 OOM、0 次重试**，PR #34 正常开出。清理：关 PR、
删 `imgbot` 分支、删夹具（`1acf1fff`）、删缓存行。

**结论：Node 的 `VmHWM` 增量是保守上界，不是 Worker 峰值的预报。** 同一张图 Node 测
+148.9MB，Worker 里连基线都没撞 128MB 墙。所以"按通道收系数"没有实测依据，**不做**；
2.66MP 的内联上限保持不变。§14.21 的 24 B/px 也是同口径的 Node 数——它对 `wide8` 的 OOM
判对了方向，但只能当上界用，不能拿来算预算余额。

**残留**：4 通道 + 3–4MP 的 Worker 行为没测——闸门已把 >2.66MP 转容器，属于"先改上限才
需要验"的范围；真要动上限，用真仓夹具复测，不要拿 Node 数当预算。

---

## 15. 可观测性（2026-12-02 定案）

**改动前的现状**（2026-12-02 盘点）：~68 处裸 `console.*`（`src/workflow/optimize-run.ts` 占 31 处），
无 logger 模块；日志前缀是 `[OptimizeRun] owner/repo`，**只有 2 处**真的插了 `run_id`；D1 只有
`runs` 终态 + 一句 `error`，无步级耗时；Workflow step 时间线只存在于
`wrangler workflows instances describe`（保留 31 天）；容器请求不带任何关联键；无告警、无归档、
无 operator 视图。

**目标序**：① 知道为什么错（诊断）→ ② 知道它坏了（告警）→ ③ 看时延与构成（形状）。
形状最贵、也最容易做成摆设，前两项落地后基本免费。

### 15.1 决策

| #   | 决策                                                                                                                                               | 理由                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| D24 | **不自建 operator UI**：一次 run 的时间线 = 结构化日志按 `run_id` 过滤 + 一个只读 JSON 端点 `/ops/run/:id`（`docs/adr/0001`）                      | 唯一读者是 operator；客户可见的摘要已由 PR body 与 digest issue 承担。加页面会拖进模板、分页、鉴权角色三套东西 |
| D25 | **`run_id` 是唯一关联键**，埋点字段与 trace 属性都不锚定任何厂商 schema（`docs/adr/0002`）                                                         | 链路跨 4 个执行上下文，CF 的自动注入不覆盖 Workflow step 与自定义 span；换目的地只改配置                       |
| D26 | **三个落点分工**：CF 面板（7 天，随手看）/ Grafana（14 天，跨组件查询 + **唯一告警台**）/ R2（365 天，冷归档）/ D1 `run_events`（90 天，裁决语义） | 每层答一个不同问题，`run_id` 是唯一的胶水（术语见 `GLOSSARY.md`）                                              |
| D27 | merged savings 按 PR 记账（2026-12-04）：`pulls` 新增 `bytes_before` / `bytes_after` / `images`；开/更新 PR 时把该片统计写入，`/api/repos/.../stats` 只对 `state='merged'` 汇总；历史 merged 行用 `scripts/backfill-merged-savings.mjs` 从 head commit message 回填。Proposed 保留原口径 | Proposed 包含未合并与重复计数；run 级字节无法拆到多片 PR（`runs.pr_number` 只记首片），直接 join 会把整轮降幅算到首片。按 PR 记账后才有“提出 vs 落地”；同一份状态也算 merged/(merged+closed) 接受率 |
| D28 | **Sentry 窄口径接入（2026-12-05）**：`@sentry/cloudflare` 只上报未捕获异常与 Workflow step 的最终失败；`dataCollection` 关掉 header / cookie / query / body / 局部变量，`tracesSampleRate: 0`；DSN 走 `SENTRY_DSN`（secret，缺省不初始化）。Workflow 用 `instrumentWorkflowWithSentry`，`fetch` / `queue` / `scheduled` 用 `withSentry` 包 default export | 用户决定推翻 2026-12-03 的暂缓结论。既有分工不变：CF 面板 / Grafana / R2 / D1 各答各的问题，Sentry 只补异常堆栈与分组，不接管日志、`run_events` 与 trace |

**明确不做**：CF Monitors（被 Grafana 取代，少一套 SQL 规则与静默逻辑）、在 Worker 内存 CF Analytics token（`workflowsAdaptive`
继续走 CLI，不为"重试次数"引入一个可读全账户分析数据的长期凭证）、自建发信（Grafana 内置 SMTP）。

### 15.2 事件模型与 logger

字段（日志与 `run_events` 同名，snake_case；**trace span attribute 用 `run.id`**，OTel 惯例）：

| 字段                                      | 说明                                                                                                                                    |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `event`                                   | `<phase>.start` / `<phase>.end` / `<phase>.error` / `decision` / `decision_omitted` / `health.*` / `metrics.daily`                      |
| `phase`                                   | `ingress` / `queue` / `lock` / `config` / `scan` / `optimize` / `commit` / `pr` / `report` / `finish`                                   |
| `run_id`                                  | 关联键；`health.*` / `metrics.daily` 可缺省                                                                                             |
| `reason`                                  | 仅 `decision`。八个码与生产者见下方对照表 |
| `level`                                   | `info` / `warn` / `error`；**`decision` 恒为 `info`**                                                                                   |
| `duration_ms`                             | 仅 `*.end`                                                                                                                              |
| `repo` / `image_path` / `msg` / `payload` | 上下文；`payload` 写入前截断到 2KB                                                                                                      |
| `skip_reason` | 仅当原因不在 `reason` 枚举内时用（如 `product_too_large`、`decode_failed`）；保留 `reason` 只装 8 个稳定裁决码 |

```ts
// src/log.ts（新增）：唯一写日志入口，禁止再出现裸 console.*
export function createLog(base: Partial<LogFields>): {
  debug(f: LogFields): void;
  info(f: LogFields): void;
  warn(f: LogFields): void;
  error(f: LogFields): void;
};
```

**实现约束**：

1. 必须 `console.log({ ... })` **传对象**（Workers Logs 才会把 key 建索引，变成可 Group By 的字段）；
   传 `JSON.stringify` 只剩全文检索。单条上限 256KB，超出被截断并标 `$cloudflare.truncated`。
2. `decision` 的 `rejected|skipped` 是**正常路径**（`level=info`），只有 `*.error` 是 `error`。
   这条直接对应"内存墙跳过只能靠 `runs.error` 猜"（§14.21 残留）。
3. 容器请求必须带 `x-run-id`（`src/optimize/oversize-client.ts` 目前只发 `content-type`），
   否则容器 stdout 落在 `containers` dataset 里也认不出是哪次 run。
4. commit message / PR body 末尾加 `<!-- imgbot-run: <run_id> -->`（渲染不可见，不破坏 §2 的
   UX 对等），让"用户反馈的那张 PR"能直接跳到 `/ops/run/<id>`。

**reason 码与生产者（2026-12-03 对齐实现）**

| 码 | 粒度 | 生产者 |
| --- | --- | --- |
| `not_smaller` | 每图 | `optimizeOne` 通用跳过分支（`optimizeImage` 返回无收益） |
| `too_large` | 每图 | 内联不可处理（>8MP / >15MB）且容器未救回 |
| `decode_failed` | 每图 | 解码失败，或容器产物结构校验不过 |
| `product_too_large` | 每图 | 产物 >20MB，超过签名提交通道。与 `too_large` 不是一回事：一个卡在**输入/算力**，一个卡在**交付通道**，补救手段也不同 |
| `out_of_memory` | 每图 | 128MB 内存墙丢弃（与 `DeliverySkipReason.out_of_memory` 同名，一套词汇） |
| `container_channel` | 每图 | 实际发出容器请求（含未被救回），`payload.rescued` 区分结果 |
| `cache_hit` | **每轮一行** | 扫描期 `image_cache` 命中，`payload` 带 replayed / own_artifact / negative 拆分 |
| `ignored` | **每轮一行** | 扫描期 `ignoredFiles` 过滤 |
| `pr_limit` | **每轮一行** | 分片上限（D19 `maxFilesPerPr` + `MAX_PR_SHARDS = 20`）导致新图延后 |

**三套词汇的映射（`decision.reason` ↔ `SkipReason` / `DeliverySkipReason` ↔ PR 披露）**

代码里有三个并行概念，别把它们当成同一个枚举：

- `SkipReason`（`src/types.ts`）：codec/扫描的结论 —— `not_smaller` / `too_large` / `decode_failed` /
  `unsupported` / `ignored`。
- `DeliverySkipReason`：**交付约束**造成的跳过，编排层判定 —— `out_of_memory` / `product_too_large`。
- `SkippedImageInfo.reason = SkipReason | DeliverySkipReason`：PR body 与 digest issue 实际接收的并集。

`decision.reason` 是**事件维度**（进 `run_events` 与日志），与上述类型的对应关系：

| `decision.reason` | 若进 PR，走哪个类型 | PR body 披露（D20） |
| --- | --- | --- |
| `not_smaller` | `SkipReason` | 只计数，不逐条 |
| `too_large` | `SkipReason` | 逐条（异常项） |
| `decode_failed` | `SkipReason` | 逐条（异常项） |
| `unsupported` | `SkipReason` | 逐条（异常项） |
| `ignored` | `SkipReason` | 不披露（由配置决定） |
| `out_of_memory` | `DeliverySkipReason` | 逐条（异常项） |
| `product_too_large` | `DeliverySkipReason` | 逐条（异常项） |
| `cache_hit` | 不进 PR 传参 | 不披露 |
| `pr_limit` | 不进 PR 传参 | 只计数（延后，下轮再处理） |
| `container_channel` | 不进 PR 传参 | 不披露（执行路径，不是结论） |

**两个稀有码的实测边界（2026-12-03，含同日修正）**

- `unsupported` 在正常管道**理论上不可达**：扫描期只放行 `png/jpe?g/gif/svg`，而
  `detectFormat()` 对这四个扩展名全部有映射。它保留为防御代码（例如将来放宽扫描正则）。
- `decode_failed` **曾经被 `not_smaller` 吞掉**：完全无效的输入不会让 codec 抛错——`stripMetadata()`
  原样返回、`reoptimizeHuffman()` 返回 null，唯一候选就是输入本身，于是记成 `not_smaller`
  （"已经最优"）。后果不只是措辞：`not_smaller` 不在 D20 披露清单里，损坏资源既不被维护者看到，
  又被写进负向缓存、永不重试。
  **已修**：`optimizeImage` 在"无更小候选"时追加判据——`format !== "svg"` 且
  `readDeclaredHeader()` 返回 null（png/jpeg/gif 的标准头都解析不出）→ 记 `decode_failed`，
  于是进 D20 披露。**行为不变**（两种都跳过），只改标签与披露口径。
  仍不覆盖的情况：解析器认得头、但解码器解不动的文件（这类还是 `not_smaller`）。

**难触发码的真仓实测（2026-12-03，`AlanVane/pictures`）**

| 码 | 结果 | 依据 |
| --- | --- | --- |
| `too_large` | ✅ 命中 | `OiaVillage…UHD.jpg` 26,826,758 B 超过 24MB 容器输入上限 → 跳过并记 `too_large` |
| `product_too_large` | ✅ 命中（临时阈值） | 真阈值下本仓没有可用样本（两张 20MB 图分别省 17%/无收益，窗口 (20,24]MB 且收益 <1.7%）。把 `skipOverSignedCeiling` 的判据临时降到 10MB 后，`CausewayStones…UHD.jpg` 的产物 21,329,992 B 被正确记为 `product_too_large`；同轮 `CPMall` 因容器返回 not_smaller（无产物）仍记 `too_large`，说明两条路径确实不同。判据已还原为 `GRAPHQL_PRODUCT_CEILING` 并重新部署 |
| `out_of_memory` | ❌ 未命中 | 被自家守卫挡住：36 B/px 估算 + >8MP/>15MB 转容器 + GIF `MAX_DECODE_PIXELS = 8e6`；故意触发等于绕过防线 |

结论：`too_large` 与 `product_too_large` 的线上行为均已确认（后者靠临时阈值，判据已还原）；
`out_of_memory` **不做**伪造验证——它被自有守卫挡着（36 B/px + 转容器 + GIF 帧数上限），
强行触发等于先拆防线，验证价值为负。它保留为防御性分支。

新增码时做三件事：在 `src/log.ts` 的枚举注释登记；判断它属于 `SkipReason`、`DeliverySkipReason`
还是两者都不进；在上表补一行。

聚合码（`cache_hit` / `ignored` / `pr_limit`）刻意不逐张落行：一轮 1153 张图逐行写会淹没时间线，
也会吃掉 500 行的图级封顶。`unsupported` 只经通用分支写入，尚未单独验证。

### 15.3 `run_events`（表结构见 §7.1）

**粒度**：每 run ~10–15 行 `phase.*`，加上**仅"非默认结果"**的图级 `decision`（跳过/失败/变大/
契约拒绝/走容器通道）。成功优化的图只进 `runs.images_optimized` 聚合，不落行。
按 50 run/天估 ≈ 750 行/天，90 天 ≈ 6.8 万行——D1 无压力。

**写入纪律（2026-12-03 定案）**：`src/events.ts` 的 `createEventRecorder` 缓冲行、**每个 phase 结束 flush 一次**
（`runPhase` 的 `finally`），每批 `env.DB.batch()` 分块 ≤50 条；**任何写入失败都不得中断 run**——只 `log.warn
({ event: "events.persist_failed" })` 并丢弃这批。图级 `decision` 每 run 封顶 **500 行**，超出只累加计数，
flush 时补一条 `decision_omitted`（`payload: {count}`）。保留期 `RETENTION_DAYS.runEvents = 90`，复用
`*/30`/`0 3` 的 `pruneExpired`（`src/maintenance.ts`）。

### 15.4 三个落点与保留

| 落点                                            | 数据                                          | 保留       | 角色                                    | 配置                                                                                                 |
| ----------------------------------------------- | --------------------------------------------- | ---------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| CF 面板（Workers Logs + Traces + `containers`） | 原始 console 输出、invocation、trace 树       | **7 天**   | 随手看"刚才发生了什么"                  | `observability.enabled`（已有）+ `traces.enabled`，`head_sampling_rate = 1`，`persist` 保持默认 true |
| Grafana Cloud（免费档）                         | 同一批日志 + trace（OTLP）                    | **14 天**  | 跨组件查询、**唯一告警台**              | 面板建 OTLP destination → `observability.logs.destinations` / `.traces.destinations`                 |
| R2 `logs/workers/{DATE}/`（桶 `image-bot-logs`）                       | Logpush `workers_trace_events`，NDJSON（对象名 `.gz`，gzip 只是传输编码，本体是明文） | **365 天** | 冷归档，翻旧账时离线读（duckdb/rclone） | Logpush job + 生命周期（30 天转 IA）；**不放 `image-bot-staging`**：该桶 `staging-expire-1d` 是全前缀 1 天过期，归档放进去次日即被删光 ；**另需 wrangler 顶层 `logpush: true`**（Worker 侧 opt-in：只建 job 不会投递） |
| D1 `run_events`                                 | 裁决语义（CF 侧不存在的事实）                 | **90 天**  | 答"为什么这张图没动"                    | §15.3                                                                                                |

**Logpush 的两道闸（2026-12-02 实测踩穿）**：① 建 job（`dataset=workers_trace_events` + `r2://…?account-id&access-key-id&secret-access-key`）；② **Worker 侧 opt-in**——wrangler 顶层 `logpush: true`，等价于面板 Worker → Settings → Observability → Logpush → Enable，且该开关只在 job 已存在时出现。只有 ① 时现象是 `enabled: true` + `last_complete: null` + `last_error: null`（CF 根本不投递，且不报错），极易被误判成凭据或桶权限问题。
**2026-12-02 端到端验收**：打开 ② 后首个批次 ~1 分钟落地，键形如 `logs/workers/20261202/20261202T153044Z_20261202T153118Z_<hex>.log.gz`；单行 NDJSON 含 `ScriptName=image-bot-cf`、`EventType`（`fetch` / `scheduled` / `queue` 皆有）、`Outcome`、`CPUTimeMs`、`Logs[]`。**判别健康不要看 `last_complete`**——投递成功后它仍可能长期为 `null`（实测 `last_complete` 在已落盘两种批次后依旧 null），可靠信号是 `cf r2 objects list --bucket-name image-bot-logs --prefix logs/workers/<YYYYMMDD>`。

**容器段的查询路径（2026-12-03）**：容器 stdout 没有可导出的 Logpush 数据集，能查的是 Worker 侧镜像：
`{service_name="image-bot-cf"} | json | event = "optimize.container_ran"`，字段 `tool` / `runtime` / `input_mb` / `output_mb`；
归档里同样可按 `event` 过滤。要看容器原始 stdout（崩溃/启动）只能进面板的 containers 数据集。

OTLP 侧的验收信号是 `cf o11y destinations get <slug>` → `configuration.jobStatus.last_complete`（2026-12-02 实测：`grafana-logs` 15:42:32Z、`grafana-traces` 15:42:37Z，`last_error` 为空）。注意同一接口里 `configuration.headers.authorization` **读取时恒为 `null`（脱敏）**，不代表没配；判错请只看 `last_error`。

事实依据（2026-12-01/02 核对，见 `docs/todo.md` 的核对命令）：Workers Logs 保留上限 7 天且
30/90/365 天档"已宣布未上线"；Grafana 免费档 14 天、内置 SMTP 与邮件 contact point、
**Tempo 告警在 Cloud 上不可用**（所以告警只建在日志上）；Logpush `workers_trace_events`
需 Workers Paid，10M req/月含内，超出 $0.05/M。

### 15.5 `/ops` 契约

```
GET /ops/run/:id      → { run, events[], pulls[], truncated }  // id 不存在或 token 错 → 404
GET /ops/health       → { stuck[], dlq{count,oldest}, lastRun{run_id,ageMs}, generatedAt }
GET /ops/recent?limit=50&state=failed
                      → { runs[], limit, state, generatedAt }
GET /ops/repo/:owner/:repo?days=30
                      → { repo, found, totals, runs[], pulls[], pullCounts[], reasons[], windowDays, generatedAt }
GET /ops/pr/:owner/:repo/:number
                      → { repo, pr_number, pull, runs[], generatedAt }
GET /ops/metrics?days=30
                      → { days, since, generatedAt, totals, daily[], reasons[], phases[], container, cache }
```

- 鉴权：`Authorization: Bearer ${OPS_TOKEN}`（`wrangler secret put`），定长比较；**token 不进 URL**
  （会落进 CF 访问日志）。不接入 GitHub session，运维面不绑死产品身份。
- `health` 判定口径：`stuck` = `runs.state='running'` 且 `created_at < now-30min`（与 `*/30`
  卡死 PR 巡检同口径）；`dlq.count` = `dead_letters` 行数，`oldest` = 最早一行时间；
  `lastRun` = 最近一行 `runs`。
- 路由：`wrangler.jsonc` 的 `assets.run_worker_first` 必须加 `/ops/*`，否则被 SPA 兜底吃掉
  （与 2026-11-18 `/api/*` 那次 500 同类坑）。
- `/ops/run` 返回体只含 `run` / `events` / `pulls` 三块：`run` 带 `error` 原文与终态，`events` 按
  `ts` 升序（默认全量，>500 行时只回最后 500 行并标 `truncated:true`），`pulls` 用于确认"这轮有没有开 PR"。
- `/ops/recent`：`state` 精确匹配（`failed`、`skipped_guard`…），`limit` 默认 50、夹到 [1, 200]。
- `/ops/repo`：按 repo 全名查询，不需要 installation_id；`reasons` 是 `run_events` 与 `runs` 的
  join（`run_events` 没有 repo 列），窗口默认 30 天、夹到 [1, 90]；`pullCounts` 覆盖
  open/merged/closed；未知仓库返回 200 + `found:false`。
- `/ops/pr`：用 `runs.pr_number` 反查，不用从 PR body 抠隐藏标记；pull 与 runs 都为空才 404。
- `/ops/metrics`：`days` 默认 30、夹到 [1, 90]；`daily` 补齐没有活动的自然日，`totals` 是窗口
  合计；`reasons` / `phases`（nearest-rank p50/p95）/ `container` / `cache` 来自 `run_events`
  （90 天），其中 container/cache 读 `decision` 的 payload（`input_bytes`/`output_bytes`、
  `count`/`replayed`/`own_artifact`/`negative`），不新增表。
- 查询参数非法（非数字/超长）→ 400 `{ error: "bad_request", field }`；鉴权失败仍统一 404。

### 15.6 告警

| 信号                                                                 | 位置                                    | 规则                                                 |
| -------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------- |
| `event = <phase>.error`                                              | Grafana（Loki）                         | 15 分钟内 count > 0 → 邮件                           |
| `event = github.rate_limit_low`                                      | Grafana（Loki）                         | 15 分钟内 count > 0 → 邮件（remaining < 10%）        |
| `event = webhook.rejected`                                           | Grafana（Loki）                         | 15 分钟内 count > 5 → 邮件（扫描器 vs secret 配错）  |
| `event = cron.*_failed` / `sweep.load_targets_failed` / `webhook.ingress_failed` / `queue.dlq_*` / `health.check_failed` | Grafana（Loki） | 15 分钟内 count > 0 → 邮件                           |
| `event = events.persist_failed`                                      | Grafana（Loki）                         | 15 分钟内 count > 0 → 邮件                           |
| `event = decision_omitted`                                           | Grafana（Loki）                         | 1 小时内 count > 0 → 邮件                            |
| `event = decision` + `reason = decode_failed`                        | Grafana（Loki）                         | 1 小时内 count > 5 → 邮件                            |
| `event = health.pr_burst`                                            | Grafana（Loki）                         | 15 分钟内 count > 0 → 邮件（1h 新开 PR ≥ 20 时发出） |
| 运行时异常（uncaught / CPU 超限 / 5xx）                              | **CF Issues**（免费 open beta，零配置） | 自动分组，可选 webhook                               |

`*/30` 的 cron 分支（`src/index.ts`）在巡检之后并列跑 `reportHealth`（`src/maintenance.ts`）：
只判 D1 才知道的三件事——不早于 30 分钟仍 `running` 的 run（与 `/ops/health` 同窗口）、
`dead_letters` 是否有行、1 小时内新开 PR 数是否达到 `MAX_PR_SHARDS`（20）。**条件为零时
一条日志都不发**（否则每 30 分钟往日志里塞"一切正常"），所以 Grafana 规则可以只写
`count > 0`。事件名：`health.stuck_run` / `health.dlq_backlog` / `health.pr_burst`
（都带 `count`；DLQ 带 `oldest`；PR burst 带 `threshold`/`window_ms`，是 warn——
满片波次可能合法，到线只要求人工确认）。自检自身失败退成 `health.check_failed` warn，
不连坐巡检。`health.no_recent_run` **不做**：安静的仓库没有 run 是正常状态，不是故障。
**只发日志，不自己发邮件**，发信统一由 Grafana 承担。

`webhook.rejected` 由 `handleWebhook` 在返回 401 之前发出，`reason` 是
`invalid_signature` / `missing_signature`，只带 `delivery_id` 与 `github_event`（不记 body、
签名或 secret）；401 响应与之前逐字一致。

`githubRequest`（`src/github/http.ts`）在所有 REST 响应后读 `x-ratelimit-*`：
`remaining / limit <= 10%` 时发 `github.rate_limit_low`（warn，带 method / path / status /
limit / remaining / remaining_pct / reset_at / resource，不记 token）。每个 isolate 最多
每分钟一条，避免大 run 的每个 blob 请求都写一行。

03:00 的 cron 另外调用 `reportDailyMetrics`（`src/metrics.ts`）：用与 `/ops/metrics` 相同的
`collectMetrics` 算昨天一天，发一条 `metrics.daily`（runs / completed / failed / skipped /
images_optimized / bytes / PR 开合关 / open_pulls）。它**每天固定一条**，不遵守 health 的
"零值不发"；失败退成 `metrics.daily_failed` warn，不连坐巡检与保留策略。

同一 `*/30` cron 在 `reportHealth` 之后跑 `reapStaleRuns`（`src/maintenance.ts`）：对
`state='running'` 且 `created_at < now-2h` 的行（每轮最多 20）标 `failed` +
`error='stale_lock_reaped'`、写 `finished_at`，再调对应 `RepoLock.finish` 释放锁/转正 pending。
事件 `health.stale_run_reaped`（warn，带 `age_min`/`released`）；查询失败退
`health.stale_reap_failed`，DO finish 失败退 `health.stale_reap_finish_failed`，都不连坐巡检。

**Grafana 侧落地记录（2026-12-03，stack `alanpally`）**

- **email contact point 只允许发给"组织成员"**。免费档共享 SMTP 会校验收件地址，非成员报
  `one or many email addresses ... are not members of this organization`。
- 邀请必须去 **grafana.com 的组织成员页**（`https://grafana.com/orgs/<org>/members`）；
  在 stack 内调 `POST /api/org/invites` 会报 `Cannot invite external user when login is disabled`
  （该 stack 走外部 IdP、关了本地登录表单）。接受邀请后该地址会出现在 stack 的成员列表里。
- **新 App Platform 的 receiver test 端点不能用来自检**：
  `POST /apis/notifications.alerting.grafana.app/v1beta1/namespaces/<ns>/receivers/<uid>/test`
  对本 stack 的 email 集成恒报 `unknown integration type: ''`（UI 建的也一样）。
  可靠自检 = 建一条 `expr: vector(1)` 的临时规则让它 `firing`，确认收到信后删掉（实测 2 分钟内到达）。
- 规则落点：folder `imgbot`、rule group `imgbot-health`、`receiver: imgbot-email`、
  `for: 0s`、`noDataState: OK`（配合"零值时根本不发日志"，没有数据不误报）、评估间隔 1m。
  当前 10 条规则 uid：`ag65aroig01kwb`（stuck_run）、`eg65arztcglc0b`（dlq_backlog）、
  `imgbot-phase-error`、`imgbot-cron-failed`、`imgbot-events-persist-failed`、
  `imgbot-webhook-rejected`、`imgbot-decision-omitted`、`imgbot-decode-failed`、
  `imgbot-pr-burst`、`imgbot-github-rate-limit`。

### 15.7 实施分期

| 阶段 | 内容                                                                 | DoD                                                                     |
| ---- | -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| P0   | 只配置：`traces.enabled`、OTLP destination、Logpush job、R2 生命周期 | **已完成（2026-12-02）**：R2 出现当日 NDJSON 批次、`grafana-logs`/`grafana-traces` 的 `jobStatus.last_complete` 均有值。额外踩穿两道闸：`logpush: true` 必须写在 Worker 配置里，只建 job 不投递（§15.4） |
| P1   | `src/log.ts` + 68 处收口 + `x-run-id` + PR 隐藏标记                  | `npm run typecheck && npm test` 零错；真 run 后按 `run_id` 能捞出全链路 |
| P2   | `run_events` DDL + 裁决写入 + `/ops` + prune                         | `curl /ops/run/<id>` 返回完整时间线；90 天 prune 有单测                 |
| P3   | cron 自检事件 + 两条 Grafana 规则 + 开 CF Issues                     | 手工注入一条 `health.stuck_run` 能收到邮件                              |
| P4   | `DESIGN.md`（本节）+ `AGENTS.md` 观察点表换成 `/ops` 命令            | 文档与实现一致                                                          |

**需要人工在后台执行（一次性，不属于代码）**：① 建 Grafana OTLP destination 并填 API key；
② 建 R2 桶 `image-bot-logs` + 生命周期（30 天 IA / 365 天删）+ Logpush job 指向它；③ 建两条 Grafana 告警规则与邮件 contact point；
④ 在 CF 面板打开 Workers Issues；⑤ `wrangler secret put OPS_TOKEN`。

### 15.8 已知限制

1. **traces 仍是 open beta**（R11）：span 名与属性名"不作稳定接口"，本方案只绑 `run_id`，
   出问题 `traces.enabled=false` 一行回退。
2. **Workflow step 不是 span**（`faas.trigger` 无 `workflow`）→ step 时间线与重试次数仍走
   `wrangler workflows instances describe`（31 天）。
3. **7/14 天之后只能查 D1**：`runs`（365 天）与 `run_events`（90 天）是长期历史，原始日志在
   R2 冷归档里需离线读。
4. **容器日志没有 Logpush 数据集**（2026-12-03 定案）：Containers FAQ 说可以导出，但账号级
   Logpush 数据集清单与 `cf logpush account-jobs create --dataset` 的枚举里都没有 containers，
   所以容器 stdout 只能看 CF 面板 7 天。**可查的容器事实因此改为镜像进 Worker 日志**：
   `optimize.container_ran` 现在带 `tool` / `runtime`（容器回传的 Node 版本）/ `input_mb` / `output_mb`，
   与其它 Worker 日志同链路（Grafana + R2 归档），不再依赖容器自己的 stdout。
5. **无自适应采样**：`head_sampling_rate = 1`；CF 只支持头部采样，没有"只采错误/慢请求"。
