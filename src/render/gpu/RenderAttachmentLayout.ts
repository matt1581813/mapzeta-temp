/** The limits actually granted by GPUDevice, rather than the adapter's maximum capabilities. */
export interface RenderAttachmentLimits {
  readonly maxColorAttachments: number;
  readonly maxColorAttachmentBytesPerSample: number;
}

/** Ordered immutable attachment format/cost proof, created at resource/pipeline preparation boundaries. */
export class RenderAttachmentLayout {
  readonly colorFormats: readonly GPUTextureFormat[];
  readonly bytesPerSample: number;
  readonly key: string;

  /**
   * Admit a color-output layout once against the actual device's count and ordered byte budget.
   * @param colorFormats Fragment output formats in location order; a private copy is retained.
   * @param limits Granted maxColorAttachments and maxColorAttachmentBytesPerSample values.
   * @throws RangeError for an unsupported format, missing limits or excess count/byte cost.
   */
  constructor(colorFormats: readonly GPUTextureFormat[], limits: RenderAttachmentLimits) {
    if (
      colorFormats.length === 0 ||
      !Number.isInteger(limits.maxColorAttachments) ||
      !Number.isInteger(limits.maxColorAttachmentBytesPerSample) ||
      colorFormats.length > limits.maxColorAttachments
    ) {
      throw new RangeError('Color attachment count exceeds granted device limits.');
    }
    let bytesPerSample = 0;
    for (const format of colorFormats) {
      const packed = _formatCost(format);
      const alignment = packed >> 8;
      bytesPerSample = Math.ceil(bytesPerSample / alignment) * alignment + (packed & 255);
    }
    if (bytesPerSample > limits.maxColorAttachmentBytesPerSample) {
      throw new RangeError(
        `Color attachments require ${bytesPerSample} bytes per sample; device allows ${limits.maxColorAttachmentBytesPerSample}.`
      );
    }
    this.colorFormats = Object.freeze(colorFormats.slice());
    this.bytesPerSample = bytesPerSample;
    this.key = colorFormats.join('|');
    Object.freeze(this);
  }
}

/**
 * @private Pack WebGPU render-target byte cost in the low byte and component alignment in the high byte. This is not texture storage size.
 */
function _formatCost(format: GPUTextureFormat): number {
  switch (format) {
    case 'r8unorm':
    case 'r8uint':
    case 'r8sint':
      return 0x101;
    case 'rg8unorm':
    case 'rg8uint':
    case 'rg8sint':
      return 0x102;
    case 'rgba8unorm':
    case 'rgba8unorm-srgb':
    case 'bgra8unorm':
    case 'bgra8unorm-srgb':
      return 0x108;
    case 'rgba8uint':
    case 'rgba8sint':
      return 0x104;
    case 'r16float':
      return 0x202;
    case 'rg16float':
      return 0x204;
    case 'rgba16float':
      return 0x208;
    case 'r32float':
    case 'r32uint':
    case 'r32sint':
      return 0x404;
    case 'rg32float':
      return 0x408;
    case 'rgba32float':
      return 0x410;
    default:
      throw new RangeError(`Unsupported render attachment format: ${format}`);
  }
}
