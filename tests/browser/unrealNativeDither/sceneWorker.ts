import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { PostProcessColorPass } from '../../../src/render/features/postProcess/PostProcessColorPass.js';
import { UnrealSdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrDisplayConsumer.js';
import { UnrealSdrOutputPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrOutputPass.js';
import type { UnrealSdrLutPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrLutPass.js';
import outputCode from '../../../src/render/features/postProcess/hdr/unreal/shaders/lutOutput.wgsl';

type Mode = 'blue' | 'ue' | 'none';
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
const scope = self as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const haltonX = [0, 0.5, 0.25, 0.75, 0.125, 0.625, 0.375, 0.875];
const haltonY = [0, 1 / 3, 2 / 3, 1 / 9, 4 / 9, 7 / 9, 2 / 9, 5 / 9];
let mode: Mode = 'blue';
let frame = 0;
let backend: WebGPUBackend;
let linear: SceneColorTarget;
let display: SceneColorTarget;
let readback: GPUBuffer;
let request: { resolve: () => void; reject: (error: Error) => void; encoded: boolean } | undefined;
const captures = new Map<UnrealSdrOutputPass, FloatProbe>();
const owners = new Map<UnrealSdrDisplayConsumer, UnrealSdrOutputPass[]>();
const preparations = new WeakMap<UnrealSdrDisplayConsumer, Promise<void>>();
const errors: string[] = [];

/** Two small real FP32 outputs reuse the full product lookup helpers; no replacement scene is rendered. */
class FloatProbe extends PostProcessColorPass {
  private readonly _values: { exposure: number[] };
  private _initial = true;
  /**
   * @param owner Sole native backend.
   * @param source Actual temporal input view.
   * @param lut Actual current product LUT.
   * @param dither Borrowed table matching the product ABI.
   */
  constructor(owner: WebGPUBackend, source: GPUTextureView, lut: GPUTextureView, dither: GPUTextureView) {
    const marker = '@fragment fn displayFragmentMain';
    const prefix = outputCode.slice(0, outputCode.indexOf(marker));
    const values = { exposure: [1, 0, 780, 560] };
    const code =
      prefix +
      '\nstruct ProbeOutput{@location(0) linear:vec4f,@location(1) display:vec4f};\n@fragment fn displayFragmentMain(@builtin(position)pixel:vec4f)->ProbeOutput{let source=textureLoad(hdrSceneColor,vec2i(pixel.xy+ueDisplay.exposure.zw),0);if(source.a<=0.0){return ProbeOutput(vec4f(0),vec4f(0));}let color=max(source.rgb/source.a*ueDisplay.exposure.x,vec3f(0));let display=clamp(ueLookup(color),vec3f(0),vec3f(1));return ProbeOutput(source,vec4f(display*source.a,source.a));}';
    super(owner, {
      shaderId: 'unrealNativeDither/floatProbe',
      label: 'Diagnostic pre-quantization 160x160 FP32 MRT',
      code,
      colorFormat: 'rgba32float',
      secondaryColorFormat: 'rgba32float',
      uniforms: { members: [{ name: 'exposure', type: 'vec4<f32>' }] },
      values,
      sourceViews: [source, lut, dither],
    });
    this._values = values;
  }
  /**
   * @param encoder Original current frame.
   * @param multiplier Actual already-admitted output exposure.
   * @returns No value; one bounded same-frame diagnostic draw.
   */
  capture(encoder: GPUCommandEncoder, multiplier: number): void {
    const changed = this._initial || this._values.exposure[0] !== multiplier;
    this._values.exposure[0] = multiplier;
    this.encodePrepared(encoder, linear.snapshot!.view, changed, display.snapshot!.view);
    this._initial = false;
  }
}

const nativeCreate = WebGPUBackend.create;
/** Test-only cold setup and final accounting, using the actual backend and context. */
WebGPUBackend.create = async function (...args: Parameters<typeof nativeCreate>) {
  backend = await nativeCreate.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  linear = new SceneColorTarget(backend);
  display = new SceneColorTarget(backend);
  for (const target of [linear, display]) {
    target.publish(target.prepare({ width: 160, height: 160, format: 'rgba32float' }));
  }
  readback = backend.createBufferResource({
    size: 819200,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const destroy = backend.destroy.bind(backend);
  /** Retire test-only readers and tiny targets before the ordinary backend closes; publish actual final counts. */
  backend.destroy = () => {
    request?.reject(new Error('Diagnostic owner destroyed'));
    request = undefined;
    for (const capture of captures.values()) {
      capture.destroy();
    }
    captures.clear();
    owners.clear();
    linear.destroy();
    display.destroy();
    backend.releaseBufferResource(readback);
    destroy();
    scope.postMessage({
      __ditherFinal: true,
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
/** Prepare bounded probe readers at the existing ownership boundary, never asynchronously in a frame. */
UnrealSdrDisplayConsumer.prototype.prepare = function () {
  let work = preparations.get(this);
  if (work !== undefined) {
    return work;
  }
  work = _prepareProbe(this);
  preparations.set(this, work);
  return work;
};
/**
 * @private
 * @param consumer Actual preparing UE owner.
 * @returns Its complete product and probe preparation.
 * @throws Actual preparation failure.
 */
async function _prepareProbe(consumer: UnrealSdrDisplayConsumer): Promise<void> {
  await nativePrepare.call(consumer);
  const access = consumer as unknown as ConsumerAccess;
  const noise = backend.createTextureView(access._dither);
  const outputs = [access._output];
  const sources = [access._source];
  if (access._alternateOutput !== undefined) {
    outputs.push(access._alternateOutput);
    sources.push(access._alternateSource!);
  }
  owners.set(consumer, outputs);
  for (let index = 0; index < outputs.length; index++) {
    const probe = new FloatProbe(backend, sources[index]!.view, access._lut.snapshot!.view, noise);
    captures.set(outputs[index]!, probe);
    await probe.prepare();
  }
}

const nativeEncode = UnrealSdrOutputPass.prototype.encode;
/** Change only the admitted diagnostic factor/phase; the original output method still encodes the real presentation. */
UnrealSdrOutputPass.prototype.encode = function (encoder, output, multiplier, blueOffset) {
  const access = this as unknown as OutputAccess;
  const values = access._values.exposure;
  const id = mode === 'blue' ? 0 : mode === 'ue' ? 1 : 2;
  const y = mode === 'ue' ? haltonY[frame]! : 0;
  if (values[2] !== y || values[3] !== id) {
    access._hasValues = false;
  }
  values[2] = y;
  values[3] = id;
  nativeEncode.call(this, encoder, output, multiplier, mode === 'ue' ? haltonX[frame]! : blueOffset);
  if (request !== undefined && !request.encoded) {
    captures.get(this)!.capture(encoder, multiplier);
    encoder.copyTextureToBuffer(
      { texture: linear.snapshot!.texture },
      { buffer: readback, bytesPerRow: 2560 },
      [160, 160]
    );
    encoder.copyTextureToBuffer(
      { texture: display.snapshot!.texture },
      { buffer: readback, bytesPerRow: 2560, offset: 409600 },
      [160, 160]
    );
    request.encoded = true;
  }
};

const nativeEnd = UnrealSdrDisplayConsumer.prototype.endFrame;
/** Advance the UE output phase only on accepted frames; resolve readback only after the actual submit. */
UnrealSdrDisplayConsumer.prototype.endFrame = function (submitted) {
  nativeEnd.call(this, submitted);
  if (submitted) {
    frame = (frame + 1) & 7;
  }
  if (request?.encoded) {
    const pending = request;
    request = undefined;
    submitted ? pending.resolve() : pending.reject(new Error('Diagnostic frame was discarded'));
  }
};
const nativeDestroy = UnrealSdrDisplayConsumer.prototype.destroy;
/** Revoke probe readers before the real LUT/dither parents, including cancelled preparations. */
UnrealSdrDisplayConsumer.prototype.destroy = function () {
  const outputs = owners.get(this);
  if (outputs !== undefined) {
    for (const output of outputs) {
      captures.get(output)?.destroy();
      captures.delete(output);
    }
    owners.delete(this);
  }
  nativeDestroy.call(this);
};

/** Select one named test factor outside the frame loop.
 * @param value Requested known diagnostic mode.
 * @returns Its name and successful frame phase.
 */
export function setDitherMode(value: Mode) {
  if (value !== 'blue' && value !== 'ue' && value !== 'none') {
    throw new Error('Unknown diagnostic factor');
  }
  mode = value;
  frame = 0;
  return { mode, frame };
}
/** Read one real same-frame ROI before tone mapping and after the full LUT, both before final dither/UNORM quantization.
 * @returns Actual FP32 values and source region; no generated image is used as an expected scene.
 * @throws Overlapping request, discarded submit, native map or retirement failure.
 */
export async function captureFloatRegion() {
  if (request !== undefined) {
    throw new Error('A float capture is already pending');
  }
  await new Promise<void>((resolve, reject) => {
    request = { resolve, reject, encoded: false };
  });
  await readback.mapAsync(GPUMapMode.READ);
  try {
    // Codex,2026-11-07: getMappedRange borrows once; native ranges may not overlap.
    // Both typed views share that one buffer and are copied before unmap.
    const mapped = readback.getMappedRange();
    return {
      region: { x: 780, y: 560, width: 160, height: 160 },
      linear: Array.from(new Float32Array(mapped, 0, 102400)),
      display: Array.from(new Float32Array(mapped, 409600, 102400)),
      errors: [...errors],
    };
  } finally {
    readback.unmap();
  }
}
/** Preserve the ordinary protocol and Worker-owned rendering loop. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
