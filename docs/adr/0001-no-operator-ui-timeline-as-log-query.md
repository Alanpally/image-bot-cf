# 不自建 operator UI：run 时间线由日志查询与只读 JSON 端点承担

唯一使用可观测性的人是 operator，不是客户，因此不为"看一次 run 怎么了"新建页面：每个 **phase** 事件以一行结构化日志发出，时间线由 hot store 的按 `run_id` 过滤 + 按时间排序还原；需要聚合视图时走一个只读 JSON 端点（`/ops/run/:id`），不写模板、不做交互。客户可见的 run 摘要已经由 PR body 与 digest issue 承担，不再重复。

**Considered Options**：站内 run 时间线页（读 D1 `run_events` 渲染）——放弃，因为它会引入前端模板、分页、鉴权角色三套东西，而查询频次是每周几次；纯 CLI——放弃，移动端与临时排查时无法使用。

**Consequences**：`/ops` 一旦成为习惯入口，会持续有人想往里加图表。加任何交互式元素前先读这一条：那意味着开始建 UI，需要新的 ADR。
