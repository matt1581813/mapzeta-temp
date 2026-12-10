import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { UnrealSdrLutPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrLutPass.js';

const scope = self as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
/** Preserve the real ordinary protocol and Worker-rAF renderer;this diagnostic adds no frame hook. */
scope.onmessage = (event: MessageEvent<unknown>): void => {
  void runtime.handleMessage(event.data);
};

/** Read the actual stable published physical column at an explicit diagnostic boundary.
 * Modification: Codex,2026-10-31 — include an actual FP32 common-color region and its RGB10A2 UE LUT for output-quantization analysis,without a frame hook.
 * @returns Native FP32 texels and the corresponding retained producer parameters;no rendered pixels are manufactured.
 * @throws Actual absent owner,native copy or mapping failure;the finite fixture retains it.
 */
export async function readHaloView() {
  const owner = runtime as unknown as {
    _backend: WebGPUBackend;
    _environment: { _current: { view: AtmosphereViewRenderer } };
  };
  const backend = owner._backend;
  const view = owner._environment._current.view;
  const front = view.front!;
  const source = front.physicalColumn;
  const bytesPerRow = Math.ceil((source.width * 16) / 256) * 256;
  const buffer = backend.createBufferResource({
    size: bytesPerRow * source.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    label: 'Explicit halo FP32 diagnostic',
  });
  const values = view.parameterValues;
  const parameters: Record<string, number[]> = {};
  for (const [name, value] of Object.entries(values)) {
    parameters[name] = Array.from(value);
  }
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyTextureToBuffer(
      { texture: source.texture },
      { buffer, bytesPerRow },
      { width: source.width, height: source.height, depthOrArrayLayers: 1 }
    );
    backend.submitTextureWork(encoder);
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      const bytes = new Float32Array(buffer.getMappedRange());
      const texels: number[] = [];
      for (let y = 0; y < source.height; y++) {
        for (let x = 0; x < source.width * 4; x++) {
          texels.push(bytes[(y * bytesPerRow) / 4 + x]!);
        }
      }
      const hdr = (
        owner._environment._current as unknown as {
          hdr: {
            _target: SceneColorSnapshot;
            _unrealDisplay: { _multiplier: number; _lut: UnrealSdrLutPass };
          };
        }
      ).hdr;
      const target = hdr._target;
      const lut = hdr._unrealDisplay._lut.snapshot!;
      const rectangle = { x: 950, y: 700, width: 300, height: 450 };
      const common = await _readNativeRegion(backend, target.texture, rectangle, 16);
      const lookup = await _readNativeRegion(
        backend,
        lut.texture,
        { x: 0, y: 0, width: lut.width, height: lut.height },
        4
      );
      return {
        width: source.width,
        height: source.height,
        format: source.format,
        frontIndex: front.index,
        parameters,
        texels,
        display: {
          rectangle,
          multiplier: hdr._unrealDisplay._multiplier,
          commonFormat: target.format,
          common: Array.from(new Float32Array(common.buffer)),
          lutFormat: lut.format,
          lut: Array.from(new Uint32Array(lookup.buffer)),
        },
      };
    } finally {
      buffer.unmap();
    }
  } finally {
    backend.releaseBufferResource(buffer);
  }
}

/** Copy a fixed actual native texture region outside any performance window.
 * @param backend Same ordinary Scene GPU owner;submission stays on its real texture-work path.
 * @param texture Actual published common-HDR or LUT texture,with its original COPY_SRC usage.
 * @param rectangle Existing integer pixel extent{x,y,width,height} selected by the fixed physical-screen diagnostic.
 * @param bytesPerPixel Native format width(16forRGBA32float,4forRGB10A2UNORM).
 * @returns Detached native bytes without row padding;no resampling,tonemapping or manufactured pixel data.
 * @throws Actual native copy/map failure;temporary buffers retire even on failure.
 */
async function _readNativeRegion(
  backend: WebGPUBackend,
  texture: GPUTexture,
  rectangle: { x: number; y: number; width: number; height: number },
  bytesPerPixel: number
): Promise<Uint8Array<ArrayBuffer>> {
  const stride = Math.ceil((rectangle.width * bytesPerPixel) / 256) * 256;
  const buffer = backend.createBufferResource({
    size: stride * rectangle.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    label: 'Explicit output precision readback',
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyTextureToBuffer(
      { texture, origin: { x: rectangle.x, y: rectangle.y } },
      { buffer, bytesPerRow: stride },
      { width: rectangle.width, height: rectangle.height, depthOrArrayLayers: 1 }
    );
    backend.submitTextureWork(encoder);
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      const mapped = new Uint8Array(buffer.getMappedRange());
      const result = new Uint8Array(rectangle.width * rectangle.height * bytesPerPixel);
      for (let y = 0; y < rectangle.height; y++) {
        result.set(
          mapped.subarray(y * stride, y * stride + rectangle.width * bytesPerPixel),
          y * rectangle.width * bytesPerPixel
        );
      }
      return result;
    } finally {
      buffer.unmap();
    }
  } finally {
    backend.releaseBufferResource(buffer);
  }
}
