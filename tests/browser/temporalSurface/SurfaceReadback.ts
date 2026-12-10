import type { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';

/** Finite diagnostic copies of the actual production motion/surface attachments;no additional GPU submit. */
export class SurfaceReadback {
  private readonly _reads: {
    texture: GPUTexture;
    buffer: GPUBuffer;
    stride: number;
    half: boolean;
    size: number;
  }[] = [];
  /**
   * @param device Actual Scene device.
   * @param history Live fixed-extent input owner.
   */
  constructor(
    device: GPUDevice,
    private readonly history: TemporalHistory
  ) {
    for (const target of [history.motion, history.surface]) {
      const half = target.format === 'rg16float';
      const size = half ? 4 : 8;
      const stride = Math.ceil((history.width * size) / 256) * 256;
      this._reads.push({
        texture: target.texture,
        buffer: device.createBuffer({
          size: stride * history.height,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        }),
        stride,
        half,
        size,
      });
    }
  }
  /**
   * @param encoder Same active Scene encoder after real geometry.
   * @returns No value;real native attachments supply every sample.
   */
  encode(encoder: GPUCommandEncoder): void {
    for (const read of this._reads) {
      encoder.copyTextureToBuffer(
        { texture: read.texture },
        { buffer: read.buffer, bytesPerRow: read.stride },
        [this.history.width, this.history.height]
      );
    }
  }
  /**
   * @returns Dense original rg16float motion and rg32float surface pixels,without row padding.
   * @throws Actual native map failure.
   */
  async read(): Promise<number[][]> {
    const result: number[][] = [];
    for (const read of this._reads) {
      await read.buffer.mapAsync(GPUMapMode.READ);
      const view = new DataView(read.buffer.getMappedRange());
      const values: number[] = [];
      for (let y = 0; y < this.history.height; y++) {
        for (let x = 0; x < this.history.width; x++) {
          for (let channel = 0; channel < 2; channel++) {
            const offset = y * read.stride + x * read.size + channel * (read.half ? 2 : 4);
            values.push(read.half ? _half(view.getUint16(offset, true)) : view.getFloat32(offset, true));
          }
        }
      }
      result.push(values);
      read.buffer.unmap();
    }
    return result;
  }
  /**
   * @returns No value;finite test map buffers retire after their explicit read.
   */
  destroy(): void {
    for (const read of this._reads) {
      read.buffer.destroy();
    }
    this._reads.length = 0;
  }
}
/**
 * @private IEEE754 half decoding of actual native storage,not a motion oracle.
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
