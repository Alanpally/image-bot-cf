# `run_id` 是唯一关联键，埋点不锚定任何可观测性厂商的 schema

`run_id`（= Workflow instance id）是唯一被允许跨 ingress → queue → workflow → DO/container 传递的关联键；所有结构化日志字段、trace span attribute、D1 事件行都以它为准。目的地的 span 名、属性名、保留期由厂商定义且会变，因此把它们当作"当前取数方式"而不是契约：换目的地（Cloudflare 面板 / Grafana / 将来的任何 OTLP 后端）只改配置，不改埋点。

**Considered Options**：把 `run_id` 塞进 W3C `traceparent` 当 trace id——放弃，CF 的 trace 传播对自定义 span 不自动生效，且 trace id 只能有一个产出方；依赖某厂商的 `instanceId`——放弃，第三方看不到 Workflow instance，只有 Cloudflare 自己懂。

**Consequences**：链路是否"连得上"取决于我们自己是否每个上下文都带上 `run_id`，而不是取决于平台能力；新增执行上下文（将来任何异步边界）必须同时加关联键，否则该段是盲区。
