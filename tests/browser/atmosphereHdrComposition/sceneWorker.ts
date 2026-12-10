/// <reference types="@webgpu/types" />
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { AtmosphereComposite } from '../../../src/render/features/postProcess/hdr/AtmosphereComposite.js';
import type {
  AtmosphereHdrProfile,
  AtmosphereDisplayInput,
} from '../../../src/render/features/postProcess/hdr/AtmosphereComposite.js';
import type { AtmosphereMedium } from '../../../src/render/features/environment/atmosphere/AtmosphereMedium.js';
import type {
  AtmosphereViewRenderer,
  AtmosphereViewFrame,
} from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import type { ResolvedAtmosphere } from '../../../src/shared/environment/AtmosphereTypes.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { OriginalAtmosphereReference } from './OriginalAtmosphereReference.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface Record {
  readonly view: AtmosphereViewRenderer;
  readonly depth: SceneDepthSnapshot;
  readonly resolved: ResolvedAtmosphere;
}
interface Access {
  readonly _environment: NaturalEnvironment;
  readonly _pipeline: FramePipeline;
  readonly _resources: ResourceClient;
}
let backend: WebGPUBackend;
let fixture: Fixture | undefined;
const counts = { textures: 0, views: 0, groups: 0, buffers: 0, writes: 0, passes: 0, submits: 0 };
const create = WebGPUBackend.create;
let preparationHold:
  { entered: boolean; release: () => void; original: GPUDevice['createComputePipelineAsync'] } | undefined;
/** Hold one real native compute-pipeline result before publication, so a newer quality can supersede its pending medium deterministically. */
function _holdMediumPreparation(): void {
  const device = backend.device;
  const original = device.createComputePipelineAsync;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold = { entered: false, release, original };
  preparationHold = hold;
  device.createComputePipelineAsync = async (descriptor) => {
    const pipeline = await original.call(device, descriptor);
    if (!hold.entered) {
      hold.entered = true;
      await gate;
    }
    return pipeline;
  };
}
/** Restore the exact native factory and release its actual result; this hook never enters ordinary Worker bundles. */
function _releaseMediumPreparation(): void {
  const hold = preparationHold!;
  backend.device.createComputePipelineAsync = hold.original;
  hold.release();
  preparationHold = undefined;
}
/** Observe real native operations only. Runtime, Scene frame transaction, depth and physical view work remain production. */
WebGPUBackend.create = async function (canvas, surface, clear) {
  backend = await create.call(this, canvas, surface, clear);
  const d = backend.device;
  const texture = d.createTexture.bind(d);
  const view = backend.createTextureView.bind(backend);
  const group = d.createBindGroup.bind(d);
  const buffer = d.createBuffer.bind(d);
  const write = d.queue.writeBuffer.bind(d.queue);
  const submit = d.queue.submit.bind(d.queue);
  const encoder = d.createCommandEncoder.bind(d);
  d.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (parent, descriptor) => {
    counts.views++;
    return view(parent, descriptor);
  };
  d.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  d.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  d.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    write(...args);
  };
  d.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  d.createCommandEncoder = (descriptor) => {
    const result = encoder(descriptor);
    const begin = result.beginRenderPass.bind(result);
    result.beginRenderPass = (descriptor) => {
      counts.passes++;
      return begin(descriptor);
    };
    return result;
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;
/** Explicit test metadata, never a normal render-frame snapshot. */
function _state() {
  const e = access._environment as unknown as {
    _epoch: number;
    _needsPrepare: boolean;
    _preparation?: { epoch: number; controller: AbortController };
    _ready?: unknown;
    _medium?: AtmosphereMedium;
  };
  const m = e._medium;
  const c = m?.scheduler.candidate;
  return {
    held: preparationHold?.entered ?? false,
    environment: access._environment.snapshot(),
    preparation: {
      epoch: e._epoch,
      needed: e._needsPrepare,
      preparing: e._preparation !== undefined,
      preparingEpoch: e._preparation?.epoch,
      aborted: e._preparation?.controller.signal.aborted,
      ready: e._ready !== undefined,
      mediumPending: m?.pending,
      needsCandidate: m?.scheduler.needsCandidate,
      activeQuality: m?.scheduler.active?.resolved.qualityID,
      desiredQuality: m?.scheduler.desired?.qualityID,
      candidate:
        c === undefined
          ? undefined
          : {
              quality: c.resolved.qualityID,
              transmittanceRow: c.transmittanceRow,
              multipleScatteringRow: c.multipleScatteringRow,
            },
      mediumStatistics: m === undefined ? undefined : { ...m.statistics, ...m.scheduler.statistics },
    },
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    requests: access._resources.diagnostics,
  };
}
/** Independent original sRGB oracle for background controls; this does not calculate a rendered output. */
function _decode(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}
const profiles: readonly {
  name: string;
  profile: AtmosphereHdrProfile | undefined;
  mode: number;
  background: readonly number[];
}[] = [
  {
    name: 'compatibility',
    profile: undefined,
    mode: 1,
    background: [_decode(0.04), _decode(0.07), _decode(0.12), 0.625],
  },
  {
    name: 'cesium-gamma1',
    profile: { kind: 'cesium', gamma: 1, physical: false },
    mode: 2,
    background: [0.04, 0.07, 0.12, 0.625],
  },
  {
    name: 'cesium-gamma2.2',
    profile: { kind: 'cesium', gamma: 2.2, physical: false },
    mode: 2,
    background: [0.04 ** 2.2, 0.07 ** 2.2, 0.12 ** 2.2, 0.625],
  },
  {
    name: 'cesium-physical',
    profile: { kind: 'cesium', gamma: 2.2, physical: true },
    mode: 3,
    background: [0.04 ** 2.2, 0.07 ** 2.2, 0.12 ** 2.2, 0.625],
  },
  {
    name: 'physical',
    profile: { kind: 'physical' },
    mode: 0,
    background: [_decode(0.04), _decode(0.07), _decode(0.12), 0.625],
  },
  {
    name: 'unreal-radiance',
    profile: { kind: 'unreal', backgroundScale: 8 },
    mode: 3,
    background: [_decode(0.04) * 8, _decode(0.07) * 8, _decode(0.12) * 8, 0.625],
  },
];

/** Independent same-frame FP32 consumer fixtures borrow actual ordinary Sky/AP/high horizon/depth. */
class Fixture {
  readonly source = new SceneColorTarget(backend);
  readonly sun = new SceneColorTarget(backend);
  readonly moon = new SceneColorTarget(backend);
  readonly target = new SceneColorTarget(backend);
  readonly referenceTarget = new SceneColorTarget(backend);
  readonly referenceSource = new SceneColorTarget(backend);
  product: AtmosphereComposite | undefined;
  reference: OriginalAtmosphereReference | undefined;
  readback: GPUBuffer | undefined;
  inputBytes: readonly number[] | undefined;
  private _decodedReference: number[] = [0, 0, 0, 0];
  readonly input: { -readonly [Key in keyof AtmosphereDisplayInput]: AtmosphereDisplayInput[Key] } = {
    revision: 1,
    lightRevision: 1,
    exposureMultiplier: 0.5,
    sunExposureMultiplier: 0.25,
    moonExposureMultiplier: 0.75,
    skyEnabled: true,
    background: { r: 0.04, g: 0.07, b: 0.12, a: 0.625 },
  };
  /**
   * @param current Actual ordinary environment record, held until explicit fixture retirement.
   */
  constructor(
    readonly current: Record,
    readonly unorm = false
  ) {}
  /** Prepare actual production/ref consumers; no surface or frame driver is replaced. */
  async prepare(): Promise<void> {
    this.source.publish(
      this.source.prepare({
        width: backend.width,
        height: backend.height,
        format: this.unorm ? (backend.format as 'bgra8unorm' | 'rgba8unorm') : 'rgba16float',
      })
    );
    for (const owner of [this.sun, this.moon]) {
      owner.publish(owner.prepare({ width: backend.width, height: backend.height }));
    }
    for (const owner of [this.target, this.referenceTarget]) {
      owner.publish(owner.prepare({ width: backend.width, height: backend.height, format: 'rgba32float' }));
    }
    if (this.unorm) {
      this.referenceSource.publish(
        this.referenceSource.prepare({ width: backend.width, height: backend.height, format: 'rgba32float' })
      );
    }
    this.product = await AtmosphereComposite.create({
      backend,
      view: this.current.view,
      source: this.source.snapshot!,
      depth: this.current.depth,
      resolved: this.current.resolved,
      bodies: { layout: 3, sun: this.sun.snapshot, moon: this.moon.snapshot },
      output: 'hdr',
    });
    this.reference = new OriginalAtmosphereReference(
      backend,
      this.current.view,
      [
        this.unorm ? this.referenceSource.snapshot! : this.source.snapshot!,
        this.sun.snapshot!,
        this.moon.snapshot!,
      ],
      this.current.depth,
      this.current.resolved.quality.horizonPerspective !== undefined
    );
    await this.reference.prepare();
    this.readback = backend.createBufferResource({
      size: backend.width * backend.height * 16 * 2 + 256,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
  }
  /** Encode production and optional independent reference/readback on the current existing Scene encoder. */
  encode(encoder: GPUCommandEncoder, profileIndex: number, alpha: number, reference: boolean): void {
    const pass = encoder.beginRenderPass({
      label: 'Controlled HDR input colors',
      colorAttachments: [
        {
          view: this.source.snapshot!.view,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: alpha === 0 ? [0, 0, 0, 0] : [0.25, 0.125, 0.0625, alpha],
        },
        {
          view: this.sun.snapshot!.view,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [1, 0.5, 0.25, 0.25],
        },
        {
          view: this.moon.snapshot!.view,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [0.125, 0.0625, 0.03125, 0.5],
        },
      ],
    });
    pass.end();
    if (this.unorm) {
      const p = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: this.referenceSource.snapshot!.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: this._decodedReference,
          },
        ],
      });
      p.end();
      encoder.copyTextureToBuffer(
        { texture: this.source.snapshot!.texture, origin: [0, 0] },
        { buffer: this.readback!, bytesPerRow: 256, offset: backend.width * backend.height * 32 },
        [1, 1]
      );
    }
    const frame = this.current.view.currentFrame!;
    const profile = profiles[profileIndex]!;
    this.product!.encode(encoder, frame, this.target.snapshot!.view, this.input);
    if (reference) {
      this.reference!.configure(frame, profile.mode, profile.background);
      this.reference!.encode(encoder, frame, this.referenceTarget.snapshot!.view);
      const bytesPerRow = backend.width * 16;
      const bytes = bytesPerRow * backend.height;
      encoder.copyTextureToBuffer(
        { texture: this.target.snapshot!.texture },
        { buffer: this.readback!, bytesPerRow },
        [backend.width, backend.height]
      );
      encoder.copyTextureToBuffer(
        { texture: this.referenceTarget.snapshot!.texture },
        { buffer: this.readback!, bytesPerRow, offset: bytes },
        [backend.width, backend.height]
      );
    }
  }
  /** Read actual native UNORM clear quantization before applying an independent CPU sRGB oracle, never assume a backend rounding convention. */
  async captureInput(): Promise<void> {
    const buffer = this.readback!;
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      const bytes = new Uint8Array(buffer.getMappedRange(), backend.width * backend.height * 32, 4);
      const rgba =
        this.source.snapshot!.format === 'bgra8unorm'
          ? [bytes[2]!, bytes[1]!, bytes[0]!, bytes[3]!]
          : Array.from(bytes);
      const alpha = rgba[3]! / 255;
      this.inputBytes = rgba;
      this._decodedReference =
        alpha === 0
          ? [0, 0, 0, 0]
          : [
              _decode(rgba[0]! / 255 / alpha) * alpha,
              _decode(rgba[1]! / 255 / alpha) * alpha,
              _decode(rgba[2]! / 255 / alpha) * alpha,
              alpha,
            ];
    } finally {
      buffer.unmap();
    }
  }
  /** Explicit admitted control mutation, never an unchanged-frame revision increment. */
  configure(index: number): void {
    this.input.hdrProfile = profiles[index]!.profile;
    this.input.revision++;
  }
  /** Compare every real native FP32 byte and preserve the actual center output. */
  async read(): Promise<unknown> {
    const buffer = this.readback!;
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      const length = backend.width * backend.height * 16;
      const bytes = new Uint8Array(buffer.getMappedRange(), 0, length * 2).slice();
      const a = bytes.subarray(0, length);
      const b = bytes.subarray(length);
      const pixel = 16 * (Math.floor(backend.height / 2) * backend.width + Math.floor(backend.width / 2));
      let different = 0;
      let maxError = 0;
      const af = new Float32Array(a.buffer, a.byteOffset, a.byteLength / 4);
      const bf = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
      for (let index = 0; index < a.length; index++) {
        if (a[index] !== b[index]) {
          different++;
        }
      }
      for (let index = 0; index < af.length; index++) {
        if (!Number.isFinite(af[index]) || !Number.isFinite(bf[index])) {
          throw new Error('Nonfinite actual atmospheric HDR output');
        }
        maxError = Math.max(maxError, Math.abs(af[index]! - bf[index]!));
      }
      const epsilon = this.unorm ? 1e-6 : 0;
      if (maxError > epsilon) {
        throw new Error(
          'Independent original atmospheric HDR mismatch: ' +
            JSON.stringify({
              different,
              maxError,
              epsilon,
              inputBytes: this.inputBytes,
              actual: Array.from(af.slice(pixel / 4, pixel / 4 + 4)),
              original: Array.from(bf.slice(pixel / 4, pixel / 4 + 4)),
            })
        );
      }
      return {
        equal: different === 0,
        comparedBytes: length,
        different,
        maxError,
        epsilon,
        inputBytes: this.inputBytes,
        center: Array.from(af.slice(pixel / 4, pixel / 4 + 4)),
      };
    } finally {
      buffer.unmap();
    }
  }
  /** Drop consumers before all owned sampled/input/output textures. */
  destroy(): void {
    this.product?.destroy();
    this.reference?.destroy();
    for (const owner of [
      this.source,
      this.sun,
      this.moon,
      this.target,
      this.referenceTarget,
      this.referenceSource,
    ]) {
      owner.destroy();
    }
    if (this.readback !== undefined) {
      backend.releaseBufferResource(this.readback);
    }
  }
}
/** Await one actually delivered Scene frame; readback follows its original accepted submit. */
async function _sample(profile: number, alpha: number, reference = true): Promise<unknown> {
  const owner = fixture!;
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  let encoder: GPUCommandEncoder;
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  backend.beginFrame = () => {
    encoder = begin();
    return encoder;
  };
  backend.endFrame = () => {
    const serial = backend.frameSubmissionSerial;
    const submits = counts.submits;
    try {
      owner.encode(encoder, profile, alpha, reference);
      end();
      resolve({
        serialDelta: backend.frameSubmissionSerial - serial,
        submitDelta: counts.submits - submits,
        viewReleased:
          (owner.product as unknown as { _attachment: { view: unknown } })._attachment.view === undefined,
      });
    } catch (error) {
      reject(error);
      throw error;
    } finally {
      backend.beginFrame = begin;
      backend.endFrame = end;
    }
  };
  try {
    const identity = await promise;
    return { identity, ...(reference ? ((await owner.read()) as object) : {}) };
  } finally {
    backend.beginFrame = begin;
    backend.endFrame = end;
  }
}
/** Execute all original structural/native branch comparisons on the current real physical inputs. */
async function _numerics(unorm = false): Promise<unknown> {
  const before = _state();
  const current = (access._environment as unknown as { _current: Record })._current;
  fixture = new Fixture(current, unorm);
  try {
    await fixture.prepare();
    const rows = [];
    for (let profile = 0; profile < (unorm ? 1 : profiles.length); profile++) {
      for (const alpha of [0, 0.5, 1]) {
        fixture.configure(profile);
        if (unorm) {
          await _sample(profile, alpha, false);
          await fixture.captureInput();
        }
        rows.push({
          profile: profiles[profile]!.name,
          alpha,
          ...((await _sample(profile, alpha)) as object),
        });
      }
    }
    const profile = unorm ? 0 : 2;
    fixture.configure(profile);
    await _sample(profile, 0.5, false);
    if (unorm) {
      await fixture.captureInput();
    }
    const stableBefore = _state();
    for (let frame = 0; frame < 24; frame++) {
      await _sample(profile, 0.5, false);
    }
    const stableAfter = _state();
    const output = await _sample(profile, 0.5);
    return { before, rows, stableBefore, stableAfter, output };
  } finally {
    fixture.destroy();
    fixture = undefined;
  }
}
/** Run the actual original Scene pipeline while explicitly paused, injecting one concrete native failure boundary. */
function _manual(profile: number, fault?: string): unknown {
  const owner = fixture!;
  const environment = access._environment;
  const nativeEncode = environment.encode.bind(environment);
  const nativeEnd = backend.endNativeFrame.bind(backend);
  const submit = backend.device.queue.submit.bind(backend.device.queue);
  const factory = backend.device.createCommandEncoder.bind(backend.device);
  let failure;
  const serial = backend.frameSubmissionSerial;
  // A production consumer executes inside Backend.draw's effect/abort boundary. Inject there, rather than before the endFrame transaction committer.
  environment.encode = (encoder, inputs, presentation) => {
    nativeEncode(encoder, inputs, presentation);
    owner.encode(encoder, profile, 0.5, true);
  };
  if (fault === 'stage') {
    backend.device.createCommandEncoder = (descriptor) => {
      const result = factory(descriptor);
      const pass = result.beginRenderPass.bind(result);
      result.beginRenderPass = (descriptor) => {
        if (descriptor.label === 'Atmospheric common HDR composition') {
          throw new Error('Intentional atmospheric HDR encode failure');
        }
        return pass(descriptor);
      };
      return result;
    };
  }
  if (fault === 'beforeSubmit') {
    backend.device.queue.submit = () => {
      throw new Error('Intentional atmospheric HDR submit rejection');
    };
  }
  if (fault === 'afterSubmit') {
    backend.endNativeFrame = () => {
      nativeEnd();
      throw new Error('Intentional atmospheric HDR post-submit observer');
    };
  }
  try {
    access._pipeline.render(performance.now());
  } catch (error) {
    failure = String(error);
  } finally {
    environment.encode = nativeEncode;
    backend.endNativeFrame = nativeEnd;
    backend.device.queue.submit = submit;
    backend.device.createCommandEncoder = factory;
  }
  return {
    failure,
    accepted: backend.frameSubmissionSerial - serial,
    viewReleased:
      (owner.product as unknown as { _attachment: { view: unknown } })._attachment.view === undefined,
  };
}
/** Revert failed B controls to A and verify actual complete original native pixels, not just serial progress. */
async function _faults(): Promise<unknown> {
  const before = _state();
  const current = (access._environment as unknown as { _current: Record })._current;
  fixture = new Fixture(current);
  try {
    await fixture.prepare();
    fixture.configure(2);
    _manual(2);
    const baseline = await fixture.read();
    const rows = [];
    for (const fault of ['stage', 'beforeSubmit', 'afterSubmit']) {
      fixture.configure(1);
      const failed = _manual(1, fault);
      fixture.configure(2);
      const recovered = _manual(2);
      const pixels = await fixture.read();
      rows.push({ fault, failed, recovered, pixels });
    }
    return { before, baseline, rows };
  } finally {
    fixture.destroy();
    fixture = undefined;
  }
}
/** Native partial resource failure and actual material group held after creation across cancellation. */
async function _lifetime(): Promise<unknown> {
  const current = (access._environment as unknown as { _current: Record })._current;
  const source = new SceneColorTarget(backend);
  source.publish(source.prepare({ width: backend.width, height: backend.height }));
  const options = {
    backend,
    view: current.view,
    source: source.snapshot!,
    depth: current.depth,
    resolved: current.resolved,
    output: 'hdr' as const,
  };
  const before = _state();
  const nativeView = backend.createTextureView.bind(backend);
  let partialError;
  backend.createTextureView = (parent, descriptor) => {
    if (parent.label === 'Absent celestial layers') {
      throw new Error('Intentional atmospheric HDR blank view failure');
    }
    return nativeView(parent, descriptor);
  };
  try {
    await AtmosphereComposite.create(options);
  } catch (error) {
    partialError = String(error);
  } finally {
    backend.createTextureView = nativeView;
  }
  const afterPartial = _state();
  const controller = new AbortController();
  const nativeGroup = backend.createBindGroup.bind(backend);
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  backend.createBindGroup = async (descriptor) => {
    const result = await nativeGroup(descriptor);
    if (Array.from(descriptor.entries).length >= 7) {
      arrived();
      await gate;
    }
    return result;
  };
  const pending = AtmosphereComposite.create({ ...options, signal: controller.signal }).then(
    (owner) => {
      owner.destroy();
      return { ok: true, error: '' };
    },
    (error) => ({ ok: false, error: String(error) })
  );
  let cancelled;
  try {
    await arrival;
    controller.abort();
    release();
    cancelled = await pending;
  } finally {
    release();
    backend.createBindGroup = nativeGroup;
  }
  const after = _state();
  source.destroy();
  return { before, partialError, afterPartial, cancelled, after };
}
/** Only explicit finite native diagnostics use the separate probe port. */
async function _command(request: { action: string }): Promise<unknown> {
  if (request.action === 'holdMediumPreparation') {
    _holdMediumPreparation();
    return _state();
  }
  if (request.action === 'releaseMediumPreparation') {
    _releaseMediumPreparation();
    return _state();
  }
  if (request.action === 'state') {
    return _state();
  }
  if (request.action === 'numerics' || request.action === 'unorm') {
    const result = await _numerics(request.action === 'unorm');
    return { ...(result as object), after: _state() };
  }
  if (request.action === 'faults') {
    const result = await _faults();
    return { ...(result as object), after: _state() };
  }
  if (request.action === 'lifetime') {
    return await _lifetime();
  }
  throw new Error('Unknown atmospheric HDR action.');
}
/** Real ordinary Viewer messages still execute the production Runtime unchanged. */
scope.onmessage = (event) => {
  if (event.data?.type === 'connectAtmosphereHdrProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = (message) => {
      void _command(message.data).then(
        (result) => port.postMessage({ id: message.data.id, result }),
        (error) => port.postMessage({ id: message.data.id, error: String(error) })
      );
    };
    port.start();
  } else {
    void runtime.handleMessage(event.data);
  }
};
