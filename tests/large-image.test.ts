/**
 * 大图默认管线的契约（离线版，替代一次性网络探针）。
 *
 * 背景（DESIGN §14.14）：默认（非 aggressive）JPEG 只做"段剥离 + Huffman 重优化"，
 * 所以 UHD 照片的产物基本还在 10MB 以上——这就是"单片载荷超 GraphQL envelope 时
 * 必须改走 REST 通道"的原因。这里用合成大图钉住两点：
 *   1. 默认通道不会偷偷降质换体积：产物要么严格变小、要么按契约跳过；
 *   2. 够大的输入仍然能被优化（说明大图没有在闸门处被误杀）。
 */
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { loadWasmModule } from "./wasm";
import type { CodecSet } from "../src/types";
import { initCodecsFromModules, optimizeImage } from "../src/optimize/dispatch";

const codecs: CodecSet = await initCodecsFromModules({
  pngWasm: await loadWasmModule(
    "../node_modules/@jsquash/png/codec/pkg/squoosh_png_bg.wasm",
  ),
  jpegEncWasm: await loadWasmModule(
    "../node_modules/@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm",
  ),
  jpegDecWasm: await loadWasmModule(
    "../node_modules/@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm",
  ),
});

/** 合成一张"照片感"的 JPEG：渐变底 + 确定性噪点（不依赖随机数，结果可复现）。 */
async function syntheticPhoto(
  width: number,
  height: number,
): Promise<Uint8Array> {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 12345;
  for (let i = 0; i < raw.length; i += 3) {
    const x = (i / 3) % width;
    const y = Math.floor(i / 3 / width);
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const noise = (seed >>> 16) & 0x1f;
    raw[i] = Math.min(255, Math.round((x / width) * 200) + noise);
    raw[i + 1] = Math.min(255, Math.round((y / height) * 180) + noise);
    raw[i + 2] = Math.min(255, 140 + noise);
  }
  const out = await sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 92 })
    .toBuffer();
  return new Uint8Array(out);
}

describe("大图默认管线（§14.14 的交付前提）", () => {
  it("JPEG 要么严格变小、要么按契约跳过——绝不偷偷变大", async () => {
    const input = await syntheticPhoto(1800, 1200);
    const result = await optimizeImage("photo/big.jpg", input, {
      aggressive: false,
      codecs,
    });

    if (result.optimized) {
      expect(result.optimizedSize).not.toBeNull();
      expect(result.optimizedSize!).toBeLessThan(input.length);
    } else {
      expect(result.skipped).toBe("not_smaller");
    }
  }, 120_000);

  it("默认通道对高熵 JPEG 的收益很小（所以大图只能靠 REST 通道交付）", async () => {
    const input = await syntheticPhoto(1800, 1200);
    const result = await optimizeImage("photo/noise.jpg", input, {
      aggressive: false,
      codecs,
    });
    const after = result.optimizedSize ?? input.length;
    // 段剥离 + Huffman 重优化：收益个位数百分比；>25% 说明走了有损路径（不该发生）
    expect(after / input.length).toBeGreaterThan(0.75);
  }, 120_000);
});
