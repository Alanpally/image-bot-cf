/**
 * 容器通道的硬上限（DESIGN.md §6.3）。
 *
 * 只放**无依赖的纯常量**：Worker 侧（`oversize-client.ts` / workflow 编排）共用同一数字，
 * 避免调用方与客户端两侧漂移。容器内是纯 JS（`container/server.mjs`），不能 import TS，
 * 那里的同名常量靠注释标注"与 limits.ts 同步"。
 */

/**
 * 送进容器的单张图字节上限（24MB）。
 *
 * 超过即视为"容器也救不了"：不构造请求、不冒容器转输的内存风险，
 * 调用方直接按 `too_large` 跳过（确定性结论，写负向缓存）。这是**硬上限**，与 dispatch
 * 的 15MB / 8MP 软降级闸门（§6.2，Worker 内存墙）分工不同：那边是"WASM 跑不动 → 试试容器"，
 * 这里是"容器也别试"。
 *
 * 为什么是 24MB 而不是更早的 40MB（2026-12-01，§14.25）：传输改成**裸字节**后，
 * Worker 侧峰值 ≈ 输入 + 响应两份（≈2× 上限）。24MB ⇒ ≈48MB 转输 + 基线，安全落在
 * 128MB 墙内；40MB 时 ≈80MB+ 基线，正是 `optimize-batch-21` 在真仓被 OOM 杀掉的档位。
 * 24MB 以上的源文件对照片类几乎必然产出 >20MB（§14.19 签名提交上限 ⇒ 反正会按
 * `product_too_large` 丢掉），真仓实测最大源文件也只有 21.3MB。
 */
export const MAX_CONTAINER_INPUT_BYTES = 24 * 1024 * 1024;
