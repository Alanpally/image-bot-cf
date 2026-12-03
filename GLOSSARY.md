# 术语表

本项目的领域语言。只收录本项目特有、且容易被混用的概念；实现细节见 `DESIGN.md`。

## 执行与可观测性

**run**：
一次完整的图片优化动作，身份是 `run_id`。
_Avoid_: job, task, build, workflow（workflow 指 Cloudflare 的编排机制本身）

**run event**：
**run** 执行过程中留下的一个结构化事实——某个 **phase** 的开始/结束、一次 **decision**、一次外部调用结果。
_Avoid_: log line, entry, record

**phase**：
**run** 的粗粒度阶段（`ingress` / `queue` / `lock` / `config` / `scan` / `optimize` / `commit` / `pr` / `report` / `finish`）。
_Avoid_: stage, stage name

**step**：
Cloudflare Workflows 的执行单元，是 **phase** 的实现载体；一个 phase 可能由一个或多个 step 组成。
_Avoid_: 用 step 指代 phase；自造 stage

**decision**：
对单张图或单个 PR 的裁决结果：`accepted` / `rejected` / `skipped`，附带 reason code。
**`rejected` 与 `skipped` 是正常路径**，只有 `error` 才是异常。
_Avoid_: error, failure, warning（用于表示拒绝时）

**correlation key**：
把一个 **run** 跨越多个执行上下文（ingress / queue consumer / workflow instance / DO / container）的记录归并到一起的键。本项目恒为 `run_id`。
_Avoid_: trace id, request id, ray id

**hot store**：
短期可查询的日志副本，用于"刚发生的事"的即时排查（保留以天计）。
_Avoid_: 日志系统、日志平台

**archive**：
长期、只追加、按日分区的原始日志冷副本，不提供在线查询，只在翻旧账时离线读取。
_Avoid_: backup, dump
