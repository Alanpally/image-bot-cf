/**
 * 优化引擎分派层 —— 见 DESIGN.md §6。
 *
 * 契约（§6 / §6.4）：
 *   `optimized` 非空 **当且仅当** 产物 ① 严格小于原文件，且 ② 再解码（无解码器时退化为
 *   结构校验）通过。任何异常路径都回到 `skipped`，绝不产出变大或损坏的字节。
 *
 * 守卫（§6.2 / §9-R4，128MB 内存墙）：
 *   - 输入 > 15MB：解码**前**直接 `too_large`（用体积换安全）；
 *   - 估算解码峰值 > 96MB：解码前判 `too_large`（§14.16 ①）。峰值按文件头的
 *     宽高 × 每像素字节推：8-bit 等价 8MP，16-bit PNG 等价 6MP；超预算的图由编排层
 *     转容器通道。
 *
 * 分派（大小写不敏感）：`.svg`→svg，`.png`→png，`.jpg`/`.jpeg`→jpeg，
 * `.gif`→gif（**纯 JS**：omggif 解码 + gifenc 编码，见 `src/optimize/gif.ts`、§9-R3）。
 * GIF 需要宿主显式注入 `codecs.gif`；未注入时仍是 `unsupported`（与 P1 行为一致）。
 *
 * §6.2：workerd 禁止运行时编译 wasm。编解码器必须由宿主构建期 import 成
 * `WebAssembly.Module` 后经 `initCodecsFromModules()` 注入；本文件（以及 src/ 下所有代码）
 * 严禁调用 `WebAssembly.compile` / `instantiate(bytes)` / fetch wasm。
 */
import type { CodecSet, OptimizeOutcome, SkipReason } from "../types";
import {
  createJpegCodec,
  readJpegSize,
  stripJpegMetadata,
  validateJpegStructure,
} from "./jpeg";
import {
  createOxipngOptimizer,
  createPngCodec,
  readPngHeader,
  stripPngMetadata,
  validatePngStructure,
} from "./png";
import { readGifSize, validateGifStructure } from "./gif";
import { createHuffmanOptimizer } from "./jpegtran";
import { looksLikeSvg, svgCodec } from "./svg";

/** §6.2：单文件体积墙（解码前判定）。 */
export const MAX_INPUT_BYTES = 15 * 1024 * 1024;

/** §6.2 峰值模型里的 RGBA 宽度（解码器统一输出 RGBA）。 */
const RGBA_BYTES_PER_PIXEL = 4;

/** §6.2 8-bit 等价像素墙：与旧 `MAX_PIXELS` 同值，保证零回归。 */
export const MAX_INLINE_DECODE_PIXELS = 8_000_000;

/**
 * §6.2 解码峰值墙（替代旧的"8MP 像素墙"，§14.16 ①）。
 *
 * 模型：解码器统一输出 RGBA，峰值 ≈ 3 × RGBA（解码结果 + 编码输入 + 编码输出）；
 * 8-bit 图像 8MP ⇒ 8,000,000 × 4 × 3 = 96MB，与旧像素墙逐像素等价（零回归）。
 *
 * 换成字节口径是为了让**每像素成本**参与判断——旧口径只看面积，把 16-bit PNG
 * （解码后 8B/px，峰值翻倍）当成 8-bit 放行，正是 §14.16 ① 要堵的洞。超预算的图
 * 走 `too_large`，由编排层转容器通道（`optimizeViaContainer`），不算失败。
 */
export const MAX_INLINE_DECODE_BYTES =
  MAX_INLINE_DECODE_PIXELS * RGBA_BYTES_PER_PIXEL * 3;

/** PNG 颜色类型 → 通道数（配合 `bitDepth` 换算每像素源字节）。 */
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * §14.21：oxipng 的 wasm 工作集实测 ≈ **24 B/px**（6.48MP 夹具 RSS 98MB → 257MB，
 * Δ159MB）。它比整条 codec 管线还重，所以 PNG 的预算必须在 12 B/px 之外再加这一项；
 * 不加的话 6.48MP 的 8-bit PNG 会先过闸门、再在 isolate 里 OOM（真仓 run 实测）。
 */
const PNG_OXIPNG_BYTES_PER_PIXEL = 24;

/** aggressive 模式的有损质量（§6.1 实测推荐值）。 */
export const JPEG_AGGRESSIVE_QUALITY = 80;

export type ImageFormat = "svg" | "png" | "jpeg";

/**
 * 内部格式集合：GIF 的 codec 是纯 JS（omggif + gifenc），但按 §6 契约需要宿主显式
 * 注入 `codecs.gif` 才参与竞争，故 `detectFormat`（P1 公开契约）仍不报告 `.gif`；
 * `optimizeImage` 在这里单独识别。
 */
type InternalFormat = ImageFormat | "gif";

/** `.gif` 扩展名判定（大小写不敏感）。 */
export function isGifPath(path: string): boolean {
  return /\.gif$/i.test(path);
}

/** 按扩展名分派（大小写不敏感）。返回 null 表示无内置 codec（含 .gif，需注入）。 */
export function detectFormat(path: string): ImageFormat | null {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return null;
  switch (path.slice(dot + 1).toLowerCase()) {
    case "svg":
      return "svg";
    case "png":
      return "png";
    case "jpg":
    case "jpeg":
      return "jpeg";
    default:
      // .gif：codec 为纯 JS（omggif + gifenc），但需注入 codecs.gif，见 optimizeImage
      return null;
  }
}

/** §6.2 体积守卫。 */
export function exceedsByteLimit(size: number): boolean {
  return size > MAX_INPUT_BYTES;
}

/** 文件头里够判断解码成本的部分（拿不到头部时为 null，不做拦截）。 */
export interface ImageHeader {
  width: number;
  height: number;
  /**
   * 源文件每像素字节数（16-bit PNG = 通道数 × 2，palette = 1 …）。
   * 缺省/低于 4 时按 RGBA 计——解码产物永远是 RGBA，不会因为源更窄而更省。
   */
  sourceBytesPerPixel?: number;
  /**
   * 额外的工作集系数（B/px）：PNG 给 oxipng 留 24，其余格式为 0。
   * 与 `sourceBytesPerPixel` 分开，因为它衡量的是"工具链额外拷贝"，不是源数据宽度。
   */
  pipelineBytesPerPixel?: number;
}

/**
 * §6.2 峰值解码字节估算：
 * `pixels × (3 × RGBA + max(0, 源每像素字节 − RGBA) + 额外工作集)`。
 *
 * 8-bit 图（palette / JPEG / GIF）是 12 B/px，与旧像素墙的 8MP 完全等价；
 * 16-bit PNG（8B/px）是 16 B/px，等价上限 6MP；
 * 再加上 oxipng 的 24 B/px，PNG 实际 36 B/px（等价 2.6MP）——这才是 PNG 的真实成本。
 */
export function estimatePeakDecodeBytes(header: ImageHeader): number {
  const pixels = header.width * header.height;
  if (!(pixels > 0)) return 0;
  const source = Math.max(
    RGBA_BYTES_PER_PIXEL,
    Math.round(header.sourceBytesPerPixel ?? RGBA_BYTES_PER_PIXEL),
  );
  const extra = Math.max(0, Math.round(header.pipelineBytesPerPixel ?? 0));
  return (
    pixels * RGBA_BYTES_PER_PIXEL * 3 +
    pixels * (source - RGBA_BYTES_PER_PIXEL) +
    pixels * extra
  );
}

/** §6.2 解码峰值守卫（超了 → `too_large` → 容器通道）。 */
export function exceedsDecodeBudget(header: ImageHeader): boolean {
  return estimatePeakDecodeBytes(header) > MAX_INLINE_DECODE_BYTES;
}

/**
 * 按路径与源字节估算**解码峰值内存**（§14.16 编排层的步骤预算用）。
 *
 * 复用单图守卫的同一套模型：`detectFormat`（`.gif` 走 `isGifPath`）→
 * `readDeclaredHeader` → `estimatePeakDecodeBytes`（PNG 含 oxipng 的 24 B/px 工作集）。
 * 拿不到格式或文件头（未知扩展名 / 字节损坏）→ `null`，调用方按 0 计即不限制。
 */
export function estimateImageDecodeBytes(
  path: string,
  bytes: Uint8Array,
): number | null {
  const format: InternalFormat | null =
    detectFormat(path) ?? (isGifPath(path) ? "gif" : null);
  if (!format) return null;
  const header = readDeclaredHeader(bytes, format);
  if (!header) return null;
  return estimatePeakDecodeBytes(header);
}

/** 按格式读头部并换算每像素源字节；拿不到头部返回 null。 */
function readDeclaredHeader(
  bytes: Uint8Array,
  format: InternalFormat,
): ImageHeader | null {
  if (format === "png") {
    const header = readPngHeader(bytes);
    if (!header) return null;
    const channels = PNG_CHANNELS[header.colorType] ?? 1;
    // 1/2/4/8 位都按 1 字节/通道（保守）；16 位是 2 字节/通道。
    const depth = header.bitDepth === 16 ? 2 : 1;
    return {
      width: header.width,
      height: header.height,
      sourceBytesPerPixel: channels * depth,
      pipelineBytesPerPixel: PNG_OXIPNG_BYTES_PER_PIXEL,
    };
  }
  if (format === "jpeg") {
    const size = readJpegSize(bytes);
    return size ? { ...size, sourceBytesPerPixel: 3 } : null;
  }
  if (format === "gif") {
    const size = readGifSize(bytes);
    return size ? { ...size, sourceBytesPerPixel: 1 } : null;
  }
  return null;
}

export interface OptimizeOptions {
  /** `.imgbotconfig` 的 aggressiveCompression */
  aggressive?: boolean;
  /** 宿主注入的编解码器（§6.2）。缺省时 SVG 用内置 svgo，JPEG 用内置段剥离。 */
  codecs?: CodecSet;
}

export interface CodecWasmModules {
  pngWasm?: WebAssembly.Module;
  jpegEncWasm?: WebAssembly.Module;
  jpegDecWasm?: WebAssembly.Module;
  /** §11-4/§11-7：oxipng 无损重压缩（ST wasm 164KB，构建期 import）。 */
  oxipngWasm?: WebAssembly.Module;
  /** §11-2：jpegtran -optimize Huffman 重优化（IJG wasm 146KB，tools/jpegtran-wasm 构建）。 */
  jpegTranWasm?: WebAssembly.Module;
}

/**
 * 宿主（worker / 测试）把构建期 import 的 wasm Module 注入到这里。
 * 这是 workerd 上唯一可用的加载路径（§6.2）。
 */
export async function initCodecsFromModules(
  modules: CodecWasmModules,
): Promise<CodecSet> {
  const codecs: CodecSet = {};
  if (modules.pngWasm) {
    codecs.png = await createPngCodec(modules.pngWasm);
    if (modules.oxipngWasm) {
      codecs.png.optimizeLossless = await createOxipngOptimizer(
        modules.oxipngWasm,
      );
    }
  }
  codecs.jpeg = await createJpegCodec({
    ...(modules.jpegEncWasm ? { encodeWasm: modules.jpegEncWasm } : {}),
    ...(modules.jpegDecWasm ? { decodeWasm: modules.jpegDecWasm } : {}),
  });
  if (modules.jpegTranWasm) {
    codecs.jpeg.reoptimizeHuffman = await createHuffmanOptimizer(
      modules.jpegTranWasm,
    );
  }
  return codecs;
}

function withDefaults(codecs: CodecSet | undefined): CodecSet {
  return {
    svg: codecs?.svg ?? svgCodec,
    // 段剥离是纯 JS，永远可用；注入的 codec 只补充 decode/encode
    jpeg: { stripMetadata: stripJpegMetadata, ...codecs?.jpeg },
    png: codecs?.png,
    // GIF 的纯 JS codec 也由宿主决定是否注入（未注入 → unsupported，保持 P1 行为）
    gif: codecs?.gif,
  };
}

/**
 * 容器通道产物的**结构**校验（§6.4 的容器侧口径，2026-12-01 补）。
 *
 * 内联候选会真的解码一遍；容器救回的图不行——它们正是"解码会撞 128MB 墙"才被送出去的，
 * 在 Worker 里再解一次等于把问题搬回来。这里只做不展开像素的检查：
 * PNG = chunk 链 + 每段 CRC（截断/损坏必被抓），JPEG = marker 链 + SOF/SOS/EOI。
 * GIF 不做（结构校验要逐帧 LZW 解码，大 GIF 的帧缓冲正是要避开的开销）——容器里是
 * `gifsicle -O3`，输入输出同格式，风险面比 PNG/JPEG 窄。SVG 不进容器。
 */
export function validateContainerOutput(
  path: string,
  bytes: Uint8Array,
): boolean {
  const format = detectFormat(path) ?? (isGifPath(path) ? "gif" : null);
  if (format === "png") return validatePngStructure(bytes);
  if (format === "jpeg") return validateJpegStructure(bytes);
  return true;
}

/**
 * 候选是否可接受（§6.4）。有 wasm 解码器时真的解一遍；没有时退化为结构校验
 * （PNG：chunk 链 + CRC；JPEG：marker 链 + SOF/SOS/EOI；GIF：块链 + 逐帧 LZW 解码）。
 */
async function validateCandidate(
  format: InternalFormat,
  bytes: Uint8Array,
  codecs: CodecSet,
): Promise<boolean> {
  if (format === "svg") {
    return looksLikeSvg(new TextDecoder().decode(bytes));
  }
  if (format === "gif") {
    // GIF 解码器是纯 JS（omggif），始终可用 ⇒ 每次都真解码校验
    return validateGifStructure(bytes);
  }
  if (format === "jpeg") {
    if (!validateJpegStructure(bytes)) return false;
    if (codecs.jpeg?.decode) {
      try {
        await codecs.jpeg.decode(bytes);
      } catch {
        return false;
      }
    }
    return true;
  }
  if (!validatePngStructure(bytes)) return false;
  if (codecs.png) {
    try {
      await codecs.png.decode(bytes);
    } catch {
      return false;
    }
  }
  return true;
}

export async function optimizeImage(
  path: string,
  bytes: Uint8Array,
  options: OptimizeOptions = {},
): Promise<OptimizeOutcome> {
  const originalSize = bytes.length;
  const skip = (reason: SkipReason): OptimizeOutcome => ({
    path,
    originalSize,
    optimizedSize: null,
    optimized: null,
    skipped: reason,
  });

  const format: InternalFormat | null =
    detectFormat(path) ?? (isGifPath(path) ? "gif" : null);
  if (!format) return skip("unsupported");
  // GIF 走纯 JS codec，但需宿主注入（§6 契约）；未注入时与 P1 一致 → unsupported
  if (format === "gif" && !options.codecs?.gif) return skip("unsupported");

  // —— 解码前守卫（§6.2）——
  if (exceedsByteLimit(originalSize)) return skip("too_large");
  const declared = readDeclaredHeader(bytes, format);
  if (declared && exceedsDecodeBudget(declared)) {
    return skip("too_large");
  }

  const codecs = withDefaults(options.codecs);
  const aggressive = options.aggressive === true;

  let candidates: Uint8Array[];
  try {
    candidates = await buildCandidates(bytes, format, aggressive, codecs);
  } catch {
    // 解码失败 / 编码抛错：宁可不优化
    return skip("decode_failed");
  }

  const smaller = candidates
    .filter(
      (candidate) => candidate.length > 0 && candidate.length < originalSize,
    )
    .sort((a, b) => a.length - b.length);

  if (smaller.length === 0) {
    // 没有更小的候选有两种可能：确实已经最优，或**解析器根本不认识这个文件**。
    // 后者用空 header 判定（`readDeclaredHeader` 只服务解码预算，但对 png/jpeg/gif
    // 都是标准头解析，解析不出就等于不是这类图；svg 无像素头，排除）。
    // 行为不变（两种都跳过），差别只在 reason 与 D20 的披露口径。
    if (format !== "svg" && declared === null) return skip("decode_failed");
    return skip("not_smaller");
  }

  for (const candidate of smaller) {
    if (await validateCandidate(format, candidate, codecs)) {
      return {
        path,
        originalSize,
        optimizedSize: candidate.length,
        optimized: candidate,
        skipped: null,
      };
    }
  }
  // 有更小的候选但没有一个通过校验 → 丢弃全部（§6.4：宁可少优化，不可损坏）
  return skip("decode_failed");
}

/** 各格式的候选产物（可能多个，dispatch 选最小且可校验者）。 */
async function buildCandidates(
  bytes: Uint8Array,
  format: InternalFormat,
  aggressive: boolean,
  codecs: CodecSet,
): Promise<Uint8Array[]> {
  if (format === "svg") {
    const input = new TextDecoder().decode(bytes);
    const optimized = codecs.svg?.optimize(input) ?? svgCodec.optimize(input);
    // 先确认是合法 SVG 根，再落成字节
    if (!looksLikeSvg(optimized)) return [];
    return [new TextEncoder().encode(optimized)];
  }

  if (format === "gif") {
    // 未注入时 optimizeImage 已提前返回 unsupported，这里只是类型兜底
    if (!codecs.gif) return [];
    // codec 内部已按 aggressive 产出候选（有损模式下会与无损候选取小者）
    return [await codecs.gif.optimize(bytes, { aggressive })];
  }

  if (format === "jpeg") {
    const candidates: Uint8Array[] = [codecs.jpeg!.stripMetadata(bytes)];
    // Huffman 重优化候选（jpegtran -optimize，§11-2）：与段剥离同场竞争取小。
    // 坏输入返回 null / 抛错 → 只丢这路候选。
    if (codecs.jpeg?.reoptimizeHuffman) {
      try {
        const reopt = codecs.jpeg.reoptimizeHuffman(bytes);
        if (reopt) candidates.push(reopt);
      } catch {
        // 丢弃此候选
      }
    }
    if (aggressive && codecs.jpeg?.decode && codecs.jpeg?.encode) {
      const img = await codecs.jpeg.decode(bytes);
      if (exceedsDecodeBudget({ width: img.width, height: img.height })) {
        return candidates; // 解码后复核（兜头部撒谎）
      }
      candidates.push(
        await codecs.jpeg.encode(img, { quality: JPEG_AGGRESSIVE_QUALITY }),
      );
    }
    return candidates;
  }

  // PNG
  const candidates: Uint8Array[] = [stripPngMetadata(bytes)];
  if (codecs.png) {
    // 无损重压缩候选（oxipng，§6.1 PNG 无损主力）：与 chunk 剥离同场竞争取小。
    // 单个候选失败不影响其余（坏文件/不认识的变体 → 只丢这路候选）。
    if (codecs.png.optimizeLossless) {
      try {
        candidates.push(await codecs.png.optimizeLossless(bytes));
      } catch {
        // oxipng 不接受该文件 → 丢弃此候选
      }
    }
    const img = await codecs.png.decode(bytes);
    if (exceedsDecodeBudget({ width: img.width, height: img.height })) {
      return candidates; // 解码后复核（兜头部撒谎）
    }
    // 注：像素无损重编码（@jsquash/png）。压缩率弱于 oxipng，仅作兜底候选。
    candidates.push(await codecs.png.encode(img));
    // aggressive 的有损候选（调色板量化，§6.1 b 路线）：与无损候选同场竞争取小
    if (aggressive && codecs.png.encodeLossy) {
      candidates.push(await codecs.png.encodeLossy(img));
    }
  }
  return candidates;
}
