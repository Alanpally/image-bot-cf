/**
 * Worker → Containers 调用封装（DESIGN.md §6.3）。
 *
 * 唯一职责：把一张超大图送进容器优化，**永不抛错**。
 * 任何失败（容器没起、超时、5xx、协议不符）都收敛成 `optimized: null`，
 * 调用方按 `too_large` / 跳过处理——单图失败绝不能炸掉整个 run（§5.3 块内 try/catch）。
 * 输入 >`MAX_CONTAINER_INPUT_BYTES` 在本地就拒绝，连请求都不构造。
 *
 * 传输（§14.25，2026-12-01 改）：**裸字节**，不走 base64/JSON 包装。
 *   POST /optimize?path=<urlencoded>&aggressive=<0|1>
 *   请求体 = 原图字节（`content-type: application/octet-stream`）
 *   响应体 = 产物字节（同 content-type），工具名走 `x-imgbot-tool` 响应头
 *
 * 为什么：旧协议把 15MB 的图变成「原字节 + binary string + base64 + JSON + UTF-8 编码」
 * 五份同时驻留，真仓单张图就撞穿 128MB 隔离内存（`optimize-batch-21` OOM）。裸字节
 * 只剩「原字节 + 请求/响应两份」，是 24MB 上限的前提。
 *
 * 容器侧保留旧 JSON 协议（`container/server.mjs`），只为部署窗口内新旧版本混跑时
 * 不误杀——Worker 只发新协议。
 */
import { getRandom } from "@cloudflare/containers";
import { MAX_CONTAINER_INPUT_BYTES } from "./limits";
import type { ImageContainer } from "./image-container";

/** 容器绑定（wrangler.jsonc containers + durable_objects 双声明）。 */
export interface OversizeEnv {
  IMAGE_CONTAINER: DurableObjectNamespace<ImageContainer>;
}

export interface OversizeResult {
  /** 非空 **当且仅当** 严格变小且容器自校验通过；否则 null（调用方跳过）。 */
  optimized: Uint8Array | null;
  /** 实际使用的工具，或 `error:<原因>` / `passthrough`。仅用于日志与统计。 */
  tool: string;
  /** 容器回传的 Node 版本（`x-imgbot-runtime`）；容器日志无法 Logpush 导出，靠它进可查链路。 */
  runtime?: string;
}

/** 单次容器调用墙钟上限。超大图 + 冷启动都在预算内（Workflow 步 10min）。 */
export const OVERSIZE_TIMEOUT_MS = 60_000;

/**
 * 负载均衡的实例数，必须与 wrangler.jsonc `containers[].max_instances` 一致，
 * 否则 getRandom 会把请求分散到超过上限的 DO 上，触发容器反复回收。
 */
export const OVERSIZE_CONTAINER_INSTANCES = 2;

/** 容器侧读取 `x-imgbot-tool` 响应头的键（协议的一部分）。 */
export const CONTAINER_TOOL_HEADER = "x-imgbot-tool";

/** 容器日志的关联键请求头（DESIGN §15.2，只用于日志归并，不参与优化语义）。 */
export const CONTAINER_RUN_ID_HEADER = "x-run-id";

/** 容器回传自身 Node 版本的响应头（容器日志无 Logpush 数据集，只能随响应回传）。 */
export const CONTAINER_RUNTIME_HEADER = "x-imgbot-runtime";

const CONTAINER_URL = "http://image-container/optimize";

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return (error.message.split("\n")[0] || error.name).slice(0, 80);
  }
  return String(error).split("\n")[0].slice(0, 80);
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * 送一张图进容器。失败/超时/无收益/超硬上限 → `optimized: null`（绝不抛错）。
 * HTTP 失败（5xx / 网络）重试 1 次；超时不再重试（省掉第二次 60s 空转）。
 */
export async function optimizeViaContainer(
  env: OversizeEnv,
  path: string,
  bytes: Uint8Array,
  aggressive: boolean,
  runId: string,
): Promise<OversizeResult> {
  // 硬上限在**碰绑定之前**判：超限的图不值得转输与容器内存，调用方按 too_large 跳过。
  if (bytes.length > MAX_CONTAINER_INPUT_BYTES) {
    return { optimized: null, tool: "error:input_too_large" };
  }

  if (!env?.IMAGE_CONTAINER) {
    return { optimized: null, tool: "error:no_binding" };
  }

  let stub: DurableObjectStub<ImageContainer>;
  try {
    stub = await getRandom(env.IMAGE_CONTAINER, OVERSIZE_CONTAINER_INSTANCES);
    // 容器冷启动：必须等端口就绪再发请求（否则 connection refused → 静默回退）
    await stub.startAndWaitForPorts();
  } catch (error) {
    return { optimized: null, tool: `error:${describeError(error)}` };
  }

  const url =
    `${CONTAINER_URL}?path=${encodeURIComponent(path)}` +
    `&aggressive=${aggressive ? 1 : 0}`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await stub.fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          // 关联键（DESIGN §15.2）：容器把它写进自己的结构化日志，
          // 容器 stdout 因此能按 run 归并，不再是一次盲盒调用。
          [CONTAINER_RUN_ID_HEADER]: runId,
        },
        body: bytes,
        signal: AbortSignal.timeout(OVERSIZE_TIMEOUT_MS),
      });

      if (!response.ok) {
        // 5xx 可能是冷启动/瞬时故障 → 重试一次；4xx 是请求本身的问题，重试无意义。
        if (attempt === 0 && response.status >= 500) continue;
        return { optimized: null, tool: `error:http_${response.status}` };
      }

      const tool = response.headers.get(CONTAINER_TOOL_HEADER) || "unknown";
      const runtime = response.headers.get(CONTAINER_RUNTIME_HEADER) ?? undefined;
      // 容器"无收益/失败"时原样回输入：体积一定 ≥ 输入，没必要把整份字节读进内存。
      const declared = Number(response.headers.get("content-length"));
      if (
        Number.isFinite(declared) &&
        (declared === 0 || declared >= bytes.length)
      ) {
        await response.body?.cancel().catch(() => {});
        return { optimized: null, tool, runtime };
      }

      // 客户端再守一道：非空且严格更小（容器已保证，双保险不额外花钱）。
      const candidate = new Uint8Array(await response.arrayBuffer());
      if (candidate.length === 0 || candidate.length >= bytes.length) {
        return { optimized: null, tool, runtime };
      }
      return { optimized: candidate, tool, runtime };
    } catch (error) {
      if (attempt === 0 && !isTimeout(error)) continue;
      return {
        optimized: null,
        tool: isTimeout(error)
          ? "error:timeout"
          : `error:${describeError(error)}`,
      };
    }
  }

  return { optimized: null, tool: "error:unreachable" };
}
