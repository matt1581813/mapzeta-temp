import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { GBufferSnapshot } from '../../../src/render/gpu/GBufferManager.js';

/** Original six-target native readback, encoded before the existing Scene submit instead of a separate readback submit. */
export class MrtReadback {
  private readonly _reads: {
    buffer: GPUBuffer;
    format: GPUTextureFormat;
    stride: number;
    texelBytes: number;
  }[] = [];
  /**
   * @param backend Actual Scene owner.
   * @param snapshot Exact complete current/pending target.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _snapshot: GBufferSnapshot
  ) {
    for (const entry of _snapshot.textures) {
      const texelBytes = entry.format === 'rgba16float' ? 8 : 4;
      const stride = Math.ceil((_snapshot.width * texelBytes) / 256) * 256;
      this._reads.push({
        buffer: _backend.device.createBuffer({
          size: stride * _snapshot.height,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        }),
        format: entry.format,
        stride,
        texelBytes,
      });
    }
  }
  /**
   * @param encoder Original frame encoder.
   * @returns No value; copies the real attachments after material encoding.
   */
  encode(encoder: GPUCommandEncoder): void {
    for (let index = 0; index < 6; index++) {
      const entry = this._snapshot.textures[index]!;
      const read = this._reads[index]!;
      encoder.copyTextureToBuffer(
        { texture: entry.texture, aspect: entry.format === 'depth32float' ? 'depth-only' : 'all' },
        { buffer: read.buffer, bytesPerRow: read.stride },
        [this._snapshot.width, this._snapshot.height]
      );
    }
  }
  /**
   * @returns Actual raw bytes and decoded center values; native map waits are confined to this finite test readback.
   */
  async read(): Promise<{ bytes: number[]; center: number[] }[]> {
    const pixels = [];
    for (const item of this._reads) {
      await item.buffer.mapAsync(GPUMapMode.READ);
      const mapped = item.buffer.getMappedRange();
      const bytes = Array.from(new Uint8Array(mapped));
      const view = new DataView(mapped);
      const base =
        Math.floor(this._snapshot.height / 2) * item.stride +
        Math.floor(this._snapshot.width / 2) * item.texelBytes;
      const count = item.format === 'rg16float' ? 2 : item.format === 'depth32float' ? 1 : 4;
      const center = [];
      for (let channel = 0; channel < count; channel++) {
        center.push(
          item.format === 'depth32float'
            ? view.getFloat32(base, true)
            : item.format.includes('16float')
              ? _half(view.getUint16(base + channel * 2, true))
              : view.getUint8(base + channel) / 255
        );
      }
      pixels.push({ bytes, center });
      item.buffer.unmap();
    }
    return pixels;
  }
  /**
   * @returns No value; retire finite test-only map buffers.
   */
  destroy(): void {
    for (const item of this._reads) {
      item.buffer.destroy();
    }
    this._reads.length = 0;
  }
}
/**
 * @private Preserve original IEEE half decoding, including subnormal and nonfinite representations.
 */
function _half(word: number): number {
  const sign = word & 32768 ? -1 : 1;
  const exponent = (word >> 10) & 31;
  const fraction = word & 1023;
  return exponent === 0
    ? sign * 2 ** -14 * (fraction / 1024)
    : exponent === 31
      ? fraction
        ? NaN
        : sign * Infinity
      : sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}
