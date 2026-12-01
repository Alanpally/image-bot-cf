# 部署后人工验收清单

CI 覆盖不了的三条链路（真实 OAuth、真实 GitHub、远程 D1）都在这里。每次**换域名 / 换 GitHub App
凭据 / 换 D1 库**之后跑一遍，约 10 分钟。

前置：确认线上版本号（`wrangler deployments list` 或部署输出），记下来——验收结论要绑定版本。

## 0. 自动检查（不需要浏览器）

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://imgbot.alanpally.com/           # 200
curl -s -o /dev/null -w "%{http_code}\n" https://imgbot.alanpally.com/docs/      # 200
curl -s -o /dev/null -w "%{http_code}\n" https://imgbot.alanpally.com/api/me     # 401（无 cookie）
curl -sI https://imgbot.alanpally.com/ | grep -iE "content-security-policy|x-content-type-options|referrer-policy|permissions-policy|strict-transport"
```

记录基线：

```bash
wrangler d1 execute image-bot-db --remote --json --command \
  "SELECT count(*) FROM sessions; SELECT name, enabled FROM repos"
```

## 1. 真实 OAuth

1. 用**无痕窗口**打开站点（避免旧 cookie）。
2. 点 Sign in with GitHub → 若未登录 GitHub 会先要账号密码/2FA；已授权过则跳过同意页。
3. 落到仪表盘，URL **不带** `?code=`，刷新仍登录。

**核对**：`sessions` 计数 +1，且 `created_at` 是刚才。

**加密核对**（真行断言，不需要浏览器）：

```bash
npm run verify:sessions        # 线上：断言 secret 在 + 每行 token/refresh 都是 v1: 密文 + 时间戳自洽
npm run verify:sessions -- --verbose   # 逐行打印形状（只打长度，不打 token）
```

退出码 0 = 全通过；1 = 有明文行／密文格式坏／secret 缺失。换过 `SESSION_ENCRYPTION_KEY`
之后**必须**跑一次——key 不一致的表现是"登录成功但下一次请求就回登录页"。

**失败信号**：`redirect_uri` 不匹配（改 GitHub App 设置）／回到登录页（多半是 `SESSION_ENCRYPTION_KEY` 不一致）。

## 2. 真实 GitHub 数据

仪表盘的仓库列表应与 `repos` 表**逐行一致**（数量、名字、开关状态）。

**失败信号**：空列表 → installation token 或 `/installation/repositories` 有问题。

## 3. 远程 D1 写链路

1. 打开某个仓库开关 → 刷新页面仍为开启。
2. **在 D1 里确认** `repos.enabled = 1`（不要只信页面）。
3. 再关掉 → D1 回到 0。

**失败信号**：页面显示成功但 D1 没变 → 写接口只改了前端状态。

## 4. 手动触发 run

1. 对一个**已全部优化过**的仓（例如 `AlanVane/org-notes`）点 Request new optimization。
2. 预期 202。

**核对**：

```bash
wrangler d1 execute image-bot-db --remote --json --command \
  "SELECT run_id, trigger, state, created_at, finished_at FROM runs \
   WHERE repo='AlanVane/org-notes' ORDER BY created_at DESC LIMIT 3"
```

预期：新增一行 `trigger=manual`，几秒内到 `skipped_nochange`，**不产生 PR**。

**冷却**：上一次 **manual** run 结束 60 秒内再点，接口返回 **429** `cooldown`（带
`retryAfterSeconds`），按钮置灰；只有"上一轮还在跑"才会走 202 `coalesced`。所以第二次点击如果
距上次结束不足 60 秒，预期是 429 而不是 202。

## 收尾

- 把改过的开关**恢复原状**（临时打开的仓要关回去）。
- 验收结论（版本号 + 日期 + 每项证据）写回 `DESIGN.md` §13.7。
