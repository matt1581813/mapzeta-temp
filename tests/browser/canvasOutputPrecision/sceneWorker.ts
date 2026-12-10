import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { PostProcessColorPass } from '../../../src/render/features/postProcess/PostProcessColorPass.js';
import { UnrealSdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrDisplayConsumer.js';
import { UnrealSdrOutputPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrOutputPass.js';
import type { UnrealSdrLutPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrLutPass.js';
import outputCode from '../../../src/render/features/postProcess/hdr/unreal/shaders/lutOutput.wgsl';

type Mode = 'blue8' | 'blueHalf8' | 'blueQuarter8' | 'none8' | 'none16';
interface BackendAccess {
  _context: GPUCanvasContext;
  _presentationTexture: GPUTexture;
}
interface ConsumerAccess {
  _source: { view: GPUTextureView };
  _alternateSource: { view: GPUTextureView } | undefined;
  _output: UnrealSdrOutputPass;
  _alternateOutput: UnrealSdrOutputPass | undefined;
  _lut: UnrealSdrLutPass;
  _dither: GPUTexture;
}
interface OutputAccess {
  _values: { exposure: number[] };
  _hasValues: boolean;
}
interface Readers {
  unorm: PlainOutput;
  float: PlainOutput;
}
const scope = self as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
let backend: WebGPUBackend;
let context: GPUCanvasContext;
let readback: GPUBuffer;
let mode: Mode = 'blue8';
let ditherStrength = 1;
let request: { resolve: () => void; reject: (error: Error) => void; encoded: boolean } | undefined;
const readers = new Map<UnrealSdrOutputPass, Readers>();
const owners = new Map<UnrealSdrDisplayConsumer, UnrealSdrOutputPass[]>();
const preparations = new WeakMap<UnrealSdrDisplayConsumer, Promise<void>>();
const errors: string[] = [];
let captured: { format: GPUTextureFormat; serial: number; stride: number; bytes: number } | undefined;

/** Same production color lookup, differing only in output attachment format and removal of intentional dither. */
class PlainOutput extends PostProcessColorPass {
  private readonly _values: { exposure: number[] };
  private _initial = true;
  /**
   * @param owner Sole Scene GPU owner.
   * @param format Actual final target format.
   * @param views Existing source/LUT/noise ABI; unused noise binding is retained for the same layout.
   */
  constructor(owner: WebGPUBackend, format: GPUTextureFormat, views: GPUTextureView[]) {
    const begin = outputCode.indexOf(' let rank=textureLoad(blueNoise,');
    const end = outputCode.indexOf(' return vec4f', begin);
    if (begin < 0 || end < begin) {
      throw new Error('Product output dither boundary changed');
    }
    const code = outputCode.slice(0, begin) + ' let noise=0.0;\n' + outputCode.slice(end);
    const values = { exposure: [1, 0, 0, 0] };
    super(owner, {
      shaderId: 'canvasOutputPrecision/' + format,
      label: 'Diagnostic full UE output ' + format,
      code,
      colorFormat: format,
      uniforms: { members: [{ name: 'exposure', type: 'vec4<f32>' }] },
      values,
      sourceViews: views,
    });
    this._values = values;
  }
  /**
   * @param encoder Original frame encoder.
   * @param output Real current presentation texture/view.
   * @param multiplier Actual current exposure/storage compensation.
   * @returns No value; retain the prepared pass and parameter storage.
   */
  encode(encoder: GPUCommandEncoder, output: GPURenderPassColorAttachment['view'], multiplier: number): void {
    const changed = this._initial || this._values.exposure[0] !== multiplier;
    this._values.exposure[0] = multiplier;
    this.encodePrepared(encoder, output, changed);
    this._initial = false;
  }
}

const nativeCreate = WebGPUBackend.create;
/** Add COPY_SRC equally to both diagnostic presentation formats at the cold setup boundary. */
WebGPUBackend.create = async function (...args: Parameters<typeof nativeCreate>) {
  backend = await nativeCreate.apply(this, args);
  context = (backend as unknown as BackendAccess)._context;
  context.configure({
    device: backend.device,
    format: backend.format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    colorSpace: 'srgb',
    toneMapping: { mode: 'standard' },
    alphaMode: 'opaque',
  });
  readback = backend.createBufferResource({
    size: 204800,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const destroy = backend.destroy.bind(backend);
  /** Release diagnostic readers before parents and publish real whole-backend counts at final retirement. */
  backend.destroy = () => {
    request?.reject(new Error('Presentation capture retired'));
    request = undefined;
    for (const value of readers.values()) {
      value.unorm.destroy();
      value.float.destroy();
    }
    readers.clear();
    owners.clear();
    backend.releaseBufferResource(readback);
    destroy();
    scope.postMessage({
      __precisionFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        errors,
      },
    });
  };
  return backend;
};

const nativePrepare = UnrealSdrDisplayConsumer.prototype.prepare;
/** Prepare both real final-target formats alongside the existing consumer; no frame creates pipelines. */
UnrealSdrDisplayConsumer.prototype.prepare = function () {
  let work = preparations.get(this);
  if (work === undefined) {
    work = _prepareReaders(this);
    preparations.set(this, work);
  }
  return work;
};
/**
 * @private
 * @param consumer Actual UE owner.
 * @returns Completed original and bounded diagnostic preparation.
 * @throws Native preparation/cancellation errors.
 */
async function _prepareReaders(consumer: UnrealSdrDisplayConsumer) {
  await nativePrepare.call(consumer);
  const owner = consumer as unknown as ConsumerAccess;
  const noise = backend.createTextureView(owner._dither);
  const outputs = [owner._output];
  const sources = [owner._source];
  if (owner._alternateOutput !== undefined) {
    outputs.push(owner._alternateOutput);
    sources.push(owner._alternateSource!);
  }
  owners.set(consumer, outputs);
  for (let index = 0; index < outputs.length; index++) {
    const views = [sources[index]!.view, owner._lut.snapshot!.view, noise];
    const unorm = new PlainOutput(backend, backend.format, views);
    const float = new PlainOutput(backend, 'rgba16float', views);
    readers.set(outputs[index]!, { unorm, float });
    await unorm.prepare();
    await float.prepare();
  }
}

const nativeEncode = UnrealSdrOutputPass.prototype.encode;
/** Use one prepared final-format pass on the original encoder; copy pixels only for an explicitly armed one-frame diagnostic. */
UnrealSdrOutputPass.prototype.encode = function (encoder, output, multiplier, offset) {
  if (mode === 'blue8' || mode === 'blueHalf8' || mode === 'blueQuarter8') {
    // Test-only strength uses an existing vec4 component. It is unused in the unchanged production shader.
    const access = this as unknown as OutputAccess;
    if (access._values.exposure[2] !== ditherStrength) {
      access._hasValues = false;
      access._values.exposure[2] = ditherStrength;
    }
    nativeEncode.call(this, encoder, output, multiplier, offset);
  } else {
    const pair = readers.get(this)!;
    (mode === 'none16' ? pair.float : pair.unorm).encode(encoder, output, multiplier);
  }
  if (request !== undefined && !request.encoded) {
    const texture = (backend as unknown as BackendAccess)._presentationTexture;
    const stride = texture.format === 'rgba16float' ? 1280 : 768;
    encoder.copyTextureToBuffer(
      { texture, origin: [780, 560] },
      { buffer: readback, bytesPerRow: stride },
      [160, 160]
    );
    captured = {
      format: texture.format,
      serial: backend.frameSubmissionSerial + 1,
      stride,
      bytes: stride * 160,
    };
    request.encoded = true;
  }
};
const nativeEnd = UnrealSdrDisplayConsumer.prototype.endFrame;
/** Permit readback mapping only after the actual same-frame submission has settled. */
UnrealSdrDisplayConsumer.prototype.endFrame = function (submitted) {
  nativeEnd.call(this, submitted);
  if (request?.encoded) {
    const pending = request;
    request = undefined;
    submitted ? pending.resolve() : pending.reject(new Error('Presentation capture submit rejected'));
  }
};
const nativeDestroy = UnrealSdrDisplayConsumer.prototype.destroy;
/** Retire both readers before the original borrowed source/LUT parents. */
UnrealSdrDisplayConsumer.prototype.destroy = function () {
  const outputs = owners.get(this);
  if (outputs !== undefined) {
    for (const output of outputs) {
      const pair = readers.get(output);
      pair?.unorm.destroy();
      pair?.float.destroy();
      readers.delete(output);
    }
    owners.delete(this);
  }
  nativeDestroy.call(this);
};

/** Change only presentation encoding at a test command boundary, not during frame execution.
 * @param value Known output factor.
 * @returns Actual configured format and SDR/color-space fields; no promise of physical display precision.
 * @throws Unknown mode, native canvas failure or an overlapping active frame.
 */
export async function setOutputMode(value: Mode) {
  if (
    value !== 'blue8' &&
    value !== 'blueHalf8' &&
    value !== 'blueQuarter8' &&
    value !== 'none8' &&
    value !== 'none16'
  ) {
    throw new Error('Unknown presentation mode');
  }
  if (backend.frameActive) {
    throw new Error('Cannot reconfigure an active native frame');
  }
  const format = value === 'none16' ? 'rgba16float' : backend.format;
  backend.device.pushErrorScope('validation');
  context.configure({
    device: backend.device,
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    colorSpace: 'srgb',
    toneMapping: { mode: 'standard' },
    alphaMode: 'opaque',
  });
  // Publish matching pipeline selection before yielding; a native rAF may run during popErrorScope.
  mode = value;
  ditherStrength = value === 'blue8' ? 1 : value === 'blueHalf8' ? 0.5 : value === 'blueQuarter8' ? 0.25 : 0;
  const validation = await backend.device.popErrorScope();
  if (validation !== null) {
    throw new Error(validation.message);
  }
  const config = context.getConfiguration()!;
  return {
    mode,
    ditherStrength,
    format: config.format,
    colorSpace: config.colorSpace,
    toneMapping: config.toneMapping,
    usage: config.usage,
  };
}

/** Read a bounded original presentation texture ROI before compositor/display conversion.
 * @returns Native bytes with actual format, row stride and accepted submission identity.
 * @throws Overlapping capture or actual native/map/submit error.
 */
export async function capturePresentation() {
  if (request !== undefined) {
    throw new Error('Presentation readback already pending');
  }
  await new Promise<void>((resolve, reject) => {
    request = { resolve, reject, encoded: false };
  });
  await readback.mapAsync(GPUMapMode.READ);
  try {
    const mapped = readback.getMappedRange();
    return {
      ...captured!,
      bytes: Array.from(new Uint8Array(mapped, 0, captured!.bytes)),
      errors: [...errors],
    };
  } finally {
    readback.unmap();
  }
}
/** Preserve ordinary protocol delivery and Worker-owned frame scheduling. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
