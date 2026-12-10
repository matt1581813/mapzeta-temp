import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import type { SceneFrameEffect } from '../../../src/render/pipeline/contracts/SceneFrameEffect.js';
import { encodeDirectReference } from './encodeDirectReference.js';

/** Compare cached Scene inputs with the exact frozen direct path inside one actual accepted frame.
 * @param backend Existing live Scene device/frame owner;the caller has settled HDR/TAA and issues no concurrent configuration changes.
 * @returns Explicit passed/failed status,exact byte mismatches and capture submit serials;the host retains failed rows before asserting.
 * @throws Actual allocation/encoding/map or submit-boundary error after restoring hooks and retiring every diagnostic resource.
 */
export async function compareSurfaceEncoding(backend: WebGPUBackend) {
  const access = backend as unknown as {
    _effect: SceneFrameEffect;
    _pass: GPURenderPassDescriptor;
    _temporalGeometry: TemporalGeometry | undefined;
  };
  const effect = access._effect;
  const textures: GPUTexture[] = [];
  const shadowViews: GPUTextureView[] = [];
  const rows: {
    format: GPUTextureFormat;
    bytes: number;
    stride: number;
    offset: number;
    shadowOffset: number;
    width: number;
    height: number;
    texture: GPUTexture;
  }[] = [];
  let readback: GPUBuffer | undefined;
  let hooked = false;
  let scopeOpen = false;
  const encode = effect.encode;
  const end = backend.endNativeFrame;
  let captureSerial = 0;
  let acceptedSerial = 0;
  try {
    backend.device.pushErrorScope('validation');
    scopeOpen = true;
    let resolveFrame!: () => void;
    let rejectFrame!: (error: unknown) => void;
    const completed = new Promise<void>((resolve, reject) => {
      resolveFrame = resolve;
      rejectFrame = reject;
    });
    let captured = false;
    /** Observe one actual surface after cached encoding and before its original HDR/TAA consumer;do not advance any history twice. */
    effect.encode = function (...args: Parameters<typeof encode>) {
      const [encoder, inputs] = args;
      try {
        captureSerial = backend.frameSubmissionSerial;
        // Surface/depth are same-frame loans. Acquire them here,not at the between-frame arming boundary.
        const geometry = access._temporalGeometry;
        const sources = [
          effect.surface!,
          ...(geometry === undefined ? [] : [geometry.history.motion, geometry.history.surface]),
          inputs.depth!,
        ];
        let length = 0;
        for (const source of sources) {
          const bytes = _bytesPerTexel(source.format);
          const stride = Math.ceil((source.width * bytes) / 256) * 256;
          const size = stride * source.height;
          const texture = backend.createTextureResource({
            label: 'Test-only direct encoding reference ' + source.format,
            size: [source.width, source.height],
            format: source.format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
          });
          textures.push(texture);
          shadowViews.push(backend.createTextureView(texture));
          rows.push({
            format: source.format,
            bytes,
            stride,
            offset: length,
            shadowOffset: length + size,
            width: source.width,
            height: source.height,
            texture,
          });
          length += size * 2;
        }
        readback = backend.createBufferResource({
          label: 'Test-only same-frame cache/direct bytes',
          size: length,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const original = access._pass;
        const colors = Array.from(original.colorAttachments) as GPURenderPassColorAttachment[];
        const shadow: GPURenderPassDescriptor = {
          ...original,
          label: 'Test-only frozen direct opaque reference',
          colorAttachments: colors.map((color, index) => ({ ...color, view: shadowViews[index]! })),
          depthStencilAttachment: {
            ...original.depthStencilAttachment!,
            view: shadowViews[colors.length]!,
          },
        };
        encodeDirectReference.call(
          { _pass: shadow, _temporalGeometry: geometry, _frameInputs: { depthEncoded: false } },
          encoder,
          inputs
        );
        for (let index = 0; index < rows.length; index++) {
          const row = rows[index]!;
          const aspect = row.format === 'depth32float' ? 'depth-only' : 'all';
          encoder.copyTextureToBuffer(
            { texture: sources[index]!.texture, aspect },
            { buffer: readback!, offset: row.offset, bytesPerRow: row.stride, rowsPerImage: row.height },
            { width: row.width, height: row.height }
          );
          encoder.copyTextureToBuffer(
            { texture: row.texture, aspect },
            {
              buffer: readback!,
              offset: row.shadowOffset,
              bytesPerRow: row.stride,
              rowsPerImage: row.height,
            },
            { width: row.width, height: row.height }
          );
        }
        captured = true;
        encode.apply(effect, args);
      } catch (error) {
        rejectFrame(error);
        throw error;
      }
    };
    /** Resolve only after the original native queue accepts that same Scene frame. */
    backend.endNativeFrame = function (this: WebGPUBackend) {
      try {
        end.call(this);
        if (captured) {
          acceptedSerial = this.frameSubmissionSerial;
          resolveFrame();
        }
      } catch (error) {
        rejectFrame(error);
        throw error;
      }
    };
    hooked = true;
    await completed;
    effect.encode = encode;
    backend.endNativeFrame = end;
    hooked = false;
    await readback!.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(readback!.getMappedRange());
    const comparisons = [];
    for (const row of rows) {
      let mismatches = 0;
      let nonzeroBytes = 0;
      for (let y = 0; y < row.height; y++) {
        for (let x = 0; x < row.width * row.bytes; x++) {
          const value = bytes[row.offset + y * row.stride + x];
          if (value !== 0) {
            nonzeroBytes++;
          }
          if (value !== bytes[row.shadowOffset + y * row.stride + x]) {
            mismatches++;
          }
        }
      }
      comparisons.push({
        format: row.format,
        width: row.width,
        height: row.height,
        comparedBytes: row.width * row.height * row.bytes,
        nonzeroBytes,
        mismatches,
      });
    }
    readback!.unmap();
    const error = await backend.device.popErrorScope();
    scopeOpen = false;
    if (error !== null) {
      throw new Error(error.message);
    }
    if (acceptedSerial !== captureSerial + 1) {
      throw new Error('Diagnostic did not settle one real Scene submit');
    }
    return {
      status: comparisons.every((row) => row.mismatches === 0) ? 'passed' : 'failed',
      captureSerial,
      acceptedSerial,
      comparisons,
      extraSceneSubmits: 0,
      scope: 'Two paths within one actual frame;not FPS or accumulated TAA screenshot equality',
    };
  } finally {
    if (hooked) {
      effect.encode = encode;
      backend.endNativeFrame = end;
    }
    if (scopeOpen) {
      await backend.device.popErrorScope();
    }
    if (readback !== undefined) {
      backend.releaseBufferResource(readback);
    }
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
  }
}

/**
 * @private Storage bytes for the actual supported diagnostic inputs;render-attachment budget cost is a different WebGPU quantity.
 */
function _bytesPerTexel(format: GPUTextureFormat): number {
  switch (format) {
    case 'rgba32float':
      return 16;
    case 'rgba16float':
    case 'rg32float':
      return 8;
    case 'rgba8unorm':
    case 'bgra8unorm':
    case 'rgba8unorm-srgb':
    case 'bgra8unorm-srgb':
    case 'rg16float':
    case 'depth32float':
      return 4;
    default:
      throw new Error('Unsupported direct-reference readback format: ' + format);
  }
}
