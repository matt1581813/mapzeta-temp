import type { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
/** Finite test reader for the actual six native targets; it never submits a separate encoder. */
export class HistoryReadback {
  private readonly _reads: {
    texture: GPUTexture;
    buffer: GPUBuffer;
    stride: number;
    bytesPerTexel: number;
    channels: number;
    half: boolean;
  }[] = [];
  private readonly _width: number;
  private readonly _height: number;
  /**
   * @param device Actual Scene device.
   * @param history Live original target owner; its targets are synchronous borrowed inputs.
   */
  constructor(device: GPUDevice, history: TemporalHistory) {
    this._width = history.width;
    this._height = history.height;
    for (const target of [
      history.motion,
      history.surface,
      history.frames[0].color,
      history.frames[0].depth,
      history.frames[1].color,
      history.frames[1].depth,
    ]) {
      const half = target.format === 'rg16float';
      const channels = target.format === 'rgba32float' ? 4 : target.format === 'r32float' ? 1 : 2;
      const bytesPerTexel = channels * (half ? 2 : 4);
      const stride = Math.ceil((history.width * bytesPerTexel) / 256) * 256;
      this._reads.push({
        texture: target.texture,
        buffer: device.createBuffer({
          size: stride * history.height,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        }),
        stride,
        bytesPerTexel,
        channels,
        half,
      });
    }
  }
  /**
   * @param encoder Same active Backend encoder after actual target writes.
   * @returns No value; encode finite copies only.
   */
  encode(encoder: GPUCommandEncoder): void {
    for (const read of this._reads) {
      encoder.copyTextureToBuffer(
        { texture: read.texture },
        { buffer: read.buffer, bytesPerRow: read.stride },
        [this._width, this._height]
      );
    }
  }
  /**
   * @returns Six actual center samples; native map synchronization is confined to this explicit test readback.
   */
  async read(): Promise<number[][]> {
    const samples = [];
    for (const read of this._reads) {
      await read.buffer.mapAsync(GPUMapMode.READ);
      const data = new DataView(read.buffer.getMappedRange());
      const offset =
        Math.floor(this._height / 2) * read.stride + Math.floor(this._width / 2) * read.bytesPerTexel;
      const values = [];
      for (let channel = 0; channel < read.channels; channel++) {
        values.push(
          read.half
            ? _half(data.getUint16(offset + 2 * channel, true))
            : data.getFloat32(offset + 4 * channel, true)
        );
      }
      samples.push(values);
      read.buffer.unmap();
    }
    return samples;
  }
  /** Read every copied byte at this explicit functional boundary,including zero-initialized row padding.
   * @returns Six native buffer byte arrays;callers freeze small fixture extents before requesting this full readback.
   * @throws Actual map failure;all successful maps are unmapped even if copying throws.
   */
  async readBytes(): Promise<number[][]> {
    const bytes: number[][] = [];
    for (const read of this._reads) {
      await read.buffer.mapAsync(GPUMapMode.READ);
      try {
        bytes.push(Array.from(new Uint8Array(read.buffer.getMappedRange())));
      } finally {
        read.buffer.unmap();
      }
    }
    return bytes;
  }
  /**
   * @returns No value; release all finite readback buffers and retained parent loans.
   */
  destroy(): void {
    for (const read of this._reads) {
      read.buffer.destroy();
    }
    this._reads.length = 0;
  }
}
/**
 * @private IEEE half decode for the real motion target,including subnormals and nonfinite values.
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
