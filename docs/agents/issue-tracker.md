# Issue tracker：GitHub

本仓库的 issue 与 spec 都是 GitHub issue，仓库固定为 `Alanpally/image-bot-cf`。所有操作走 `gh` CLI（在 clone 内运行时会自动推断仓库）。

## 约定

- 新建：`gh issue create --title "..." --body "..."`。多行 body 用 heredoc。
- 读取：`gh issue view <number> --json number,title,body,labels,comments`。
- 列表：`gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`，再按需加 `--label`、`--state` 过滤。
- 设为子 issue：`gh issue create --parent <parent> ...`，或事后 `gh issue edit <parent> --add-sub-issue <child>`（`gh` 2.94+）。旧版 `gh`：`gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>`（数据库 id，见下方阻塞说明）。不支持子 issue 时，在子 issue body 顶部写 `Part of #<parent>`。
- 阻塞：用 GitHub 原生 issue dependencies，这是唯一在 UI 可见的表示。`gh issue create --blocked-by <n>,<n> ...` 或 `gh issue edit <child> --add-blocked-by <blocker>`（`gh` 2.94+）。旧版 `gh`：`gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`，`<blocker-db-id>` 是阻塞者的数字数据库 id（`gh api repos/<owner>/<repo>/issues/<n> --jq .id`），不是 `#number` 或 `node_id`。接口不可用时，退化为在子 issue body 顶部写 `Blocked by: #<n>, #<n>`。所有阻塞者都关闭才算解除。
- 统计未关闭的阻塞者：`gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`（0 表示可以开工）。`gh issue view <n> --json blockedBy` 会包含已关闭的阻塞者，需过滤：`--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`。
- 评论：`gh issue comment <number> --body "..."`。
- 打标签 / 去标签：`gh issue edit <number> --add-label "..."` / `--remove-label "..."`。
- 关闭：先 `gh issue comment <number> --body "..."` 说明原因，再 `gh issue close <number>`。对已关闭的 issue 用 `gh issue close --comment` 会丢掉评论但仍退出 0。

只往用户自己的仓库里建 issue。fork 里 `gh` 可能默认指向上游父仓库，因此每个会话第一次 `gh issue create` 前先 `gh repo view --json nameWithOwner` 核对。

## PR 是否算 triage 入口

**PRs as a request surface: no.**（如果本仓库把外部 PR 当作功能请求，改成 `yes`；`/triage` 会读这个开关。）

设为 `yes` 时，PR 与 issue 走同一套标签与状态，把命令换成 `gh pr` 对应项：

- 读取：`gh pr view <number>`，再 `gh pr view <number> --comments`（非 TTY 下 `--comments` 只打印评论不打印正文），diff 用 `gh pr diff <number>`。
- 列出待 triage 的外部 PR：`gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`。
- 评论 / 打标签 / 关闭：`gh pr comment`、`gh pr edit --add-label` / `--remove-label`、`gh pr close`。

GitHub 的 issue 与 PR 共用编号，裸 `#42` 可能两者都是：先 `gh pr view 42`，失败再 `gh issue view 42`。

## 技能说要 "publish to the issue tracker"

新建一个 GitHub issue。

## 技能说要 "fetch the relevant ticket"

按上面的读取命令读该 issue。

## Wayfinding 操作

`/wayfinder` 使用。地图（map）是一个 issue，ticket 是它的子 issue。

- 地图：一个打了 `wayfinder:map` 标签的 issue，承载 Notes / Decisions-so-far / Fog 正文。`gh issue create --label wayfinder:map`。
- 子 ticket：用 GitHub sub-issue 挂到地图下（见"设为子 issue"）。不支持 sub-issue 时，把子 issue 加进地图正文的 task list，并在子 issue 顶部写 `Part of #<map>`。标签为 `wayfinder:<type>`（`research` / `prototype` / `grilling` / `task`）。被认领后 assign 给执行者。
- 阻塞：见上文。
- 找可开工的 ticket：按地图顺序列出无 assignee、无未关闭阻塞者的子 issue，第一个即胜出。`gh api --paginate repos/{owner}/{repo}/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`。不支持 sub-issue 时改读地图正文的 task list，并剔除有 assignee 或在 `Blocked by` 行里有未关闭 issue 的条目。
- 认领：`gh issue edit <n> --add-assignee @me`，必须是本会话的第一次写操作。
- 解决：`gh issue comment <n> --body "<答案>"`，再 `gh issue close <n>`，最后把上下文指针（gist + 链接）追加到地图的 Decisions-so-far。
