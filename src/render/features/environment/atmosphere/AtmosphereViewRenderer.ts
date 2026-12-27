// Native current-view LUT production adapted from accepted Cesium (Apache-2.0).
// Exact numerical shader/reference identities: artifacts/migration/atmosphereView/reference.
import type { Ellipsoid } from '@cesium/core';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { UniformPageSet, UniformPageSlot } from '../../../gpu/UniformPageSet.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../gpu/uniforms/createPreparedUniformWriter.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type { AtmosphereMedium, AtmosphereMediumLease } from './AtmosphereMedium.js';
import type { AtmosphereLutTexture } from './AtmosphereLutResources.js';
import type {
  AtmosphereView,
  AtmosphereViewSource,
  AtmosphereLightSnapshot,
  CapturedAtmosphereView,
} from './AtmosphereView.js';
import { captureAtmosphereView } from './AtmosphereCoordinates.js';
import { AtmosphereViewState } from './AtmosphereViewState.js';
import type { AtmosphereViewPlan } from './AtmosphereViewState.js';
import { createAtmosphereUniformValues, vectorMembers } from './AtmosphereUniformValues.js';
import type { AtmosphereUniformValues } from './AtmosphereUniformValues.js';
import skyCode from './shaders/skyView.wgsl';
import { withAtmosphereViewGeometry } from './AtmosphereShaderSource.js';
import aerialCode from './shaders/aerialPerspective.wgsl';
import horizonCode from './shaders/horizonPerspective.wgsl';
import quadratureCode from './shaders/volumeQuadrature.wgsl';

type Kind = 'skyView' | 'aerialPerspective' | 'horizonPerspective';
type MutableView = { -readonly [Key in keyof AtmosphereView]: AtmosphereView[Key] };
export interface AtmosphereViewTexture {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly format: 'rgba16float' | 'rgba32float';
}
interface Pair {
  readonly sky: AtmosphereViewTexture;
  readonly physicalColumn: AtmosphereViewTexture;
  readonly aerial: AtmosphereViewTexture;
  readonly horizon: AtmosphereViewTexture | undefined;
  bindings: Partial<Record<Kind, BindGroupRecord>>;
}
/** One of four stable texture identities. Pixels are valid for the encoded current frame/front, and may be overwritten when non-front; this is not temporal history. */
export interface AtmosphereViewOutput {
  readonly index: number;
  readonly generation: number;
  readonly sky: AtmosphereViewTexture;
  /** Full optical-column L/65536 and grey T on the AP screen grid; follows the accepted aerial index, including camera rotation. */
  readonly physicalColumn: AtmosphereViewTexture;
  readonly aerial: AtmosphereViewTexture;
  readonly horizon: AtmosphereViewTexture | undefined;
  readonly sampler: GPUSampler;
}
/** Synchronous frame loan. The AP uniform address describes its physical sampling/provenance, not a continuously updated HDR/display block. */
export interface AtmosphereViewFrame {
  output: AtmosphereViewOutput;
  view: CapturedAtmosphereView;
  readonly values: AtmosphereUniformValues;
  readonly uniform: UniformPageSlot;
}
interface Kernel {
  readonly material: BindGroupLayoutRecord;
  readonly pipeline: PipelineHandle<GPUComputePipeline>;
  readonly slot: UniformPageSlot;
  readonly offsets: Uint32Array<ArrayBuffer>;
  readonly write: () => boolean;
}
export interface AtmosphereViewRendererOptions {
  readonly backend: WebGPUBackend;
  readonly medium: AtmosphereMedium;
  readonly ellipsoid: Ellipsoid;
  readonly signal?: AbortSignal;
}
const identity = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** A completed-medium lease plus two native Sky/AP destinations; same-frame view work is never sliced across later frames. */
export class AtmosphereViewRenderer {
  readonly statistics = {
    skyViewDispatches: 0,
    aerialPerspectiveDispatches: 0,
    horizonPerspectiveDispatches: 0,
    acceptedFrames: 0,
    discardedFrames: 0,
  };
  private readonly _backend: WebGPUBackend;
  private readonly _medium: AtmosphereMedium;
  private readonly _ellipsoid: Ellipsoid;
  private readonly _generation: number;
  private _lease: AtmosphereMediumLease | undefined;
  private _destroyed = false;
  private _pages: UniformPageSet | undefined;
  private _empty: GPUBindGroup | undefined;
  private _sampler: GPUSampler | undefined;
  private readonly _textures: GPUTexture[] = [];
  private readonly _groups: BindGroupRecord[] = [];
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: PipelineHandle<GPUComputePipeline>[] = [];
  private readonly _kernels: Partial<Record<Kind, Kernel>> = {};
  private readonly _pairs: Pair[] = [];
  private readonly _outputs: AtmosphereViewOutput[] = [];
  private readonly _state = new AtmosphereViewState();
  private readonly _source: AtmosphereViewSource = {
    positionWC: { x: 0, y: 0, z: 0 },
    viewMatrix: identity,
    inverseProjection: identity,
    projectionKind: 'perspective',
    viewRevision: 0,
    projectionRevision: 0,
    viewport: { x: 0, y: 0, width: 1, height: 1 },
  };
  private _capture: CapturedAtmosphereView | undefined;
  private _packingCapture: CapturedAtmosphereView | undefined;
  private _packingResolved: ResolvedAtmosphere | undefined;
  private _lightRevision = -1;
  private readonly _projection = Array.from(identity);
  private readonly _rotation = Array.from(identity);
  private readonly _viewport = [0, 0, 1, 1];
  private readonly _packingView: MutableView;
  private readonly _values: AtmosphereUniformValues;
  private _writer: PreparedUniformWriter | undefined;
  private _frame: AtmosphereViewFrame | undefined;
  private _plan: AtmosphereViewPlan | undefined;
  private _start: number | undefined;
  private _encoded = false;
  private _parametersDirty = false;
  private readonly _pass: GPUComputePassDescriptor = { label: 'MapZeta atmosphere current view' };

  /**
   * @private Construction retains no extra device/queue; create owns asynchronous admission and failure cleanup.
   */
  private constructor(options: AtmosphereViewRendererOptions, lease: AtmosphereMediumLease) {
    this._backend = options.backend;
    this._medium = options.medium;
    this._ellipsoid = options.ellipsoid;
    this._generation = options.backend.deviceGeneration;
    this._lease = lease;
    this._packingView = {
      observer: [0, 0, lease.resolved.km.bottomRadius],
      height: 0,
      mapScale: [0.001, 0.001, 0.001],
      up: [0, 0, 1],
      tangentX: [1, 0, 0],
      tangentY: [0, 1, 0],
      viewport: this._viewport,
      orthographic: false,
      inverseProjection: this._projection,
      inverseViewRotation: this._rotation,
    };
    this._values = createAtmosphereUniformValues(lease.resolved, this._packingView);
  }
  /** Prepare complete destinations/programs/bindings on the same Backend, retaining the actually completed T/MS before any await.
   * @param options Actual Backend/medium/Scene ellipsoid and optional local cancellation.
   * @returns Prepared owner with no published pixels before the first successful frame.
   * @throws Error for absent/inactive medium, cancellation, native preparation or device retirement; all partial acquisitions are released.
   */
  static async create(options: AtmosphereViewRendererOptions): Promise<AtmosphereViewRenderer> {
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
      throw new TypeError('Atmosphere view signal must be a local AbortSignal.');
    }
    if (options.backend !== options.medium.backend) {
      throw new Error('Atmosphere view and medium must share the same Backend.');
    }
    if (options.signal?.aborted) {
      throw new DOMException('Atmosphere view preparation cancelled.', 'AbortError');
    }
    const lease = options.medium.retainCurrent();
    if (lease === undefined) {
      throw new Error('No actually completed atmosphere medium exists.');
    }
    const renderer = new AtmosphereViewRenderer(options, lease);
    try {
      await renderer._initialize(options.signal);
      return renderer;
    } catch (error) {
      renderer.destroy();
      throw error;
    }
  }
  /** Existing four combinations for a real consumer's binding preparation, not per-frame group acquisition. */
  get outputs(): readonly AtmosphereViewOutput[] {
    return this._outputs;
  }
  /**
   * @returns Actual T pixels retained by this view's existing medium lease; local consumers must retire before this view owner.
   */
  get transmittance(): AtmosphereLutTexture {
    return this._lease!.transmittance;
  }
  /**
   * @returns Actual multiple-scattering LUT retained by this view's medium lease.
   */
  get multipleScattering(): AtmosphereLutTexture {
    return this._lease!.multipleScattering;
  }
  /**
   * @returns Stable private512-byte source for a prepared same-view consumer; it does not capture history or create a snapshot.
   */
  get parameterValues(): AtmosphereUniformValues {
    return this._values;
  }
  /** Prepared current-frame physical sampling address. Bind once, consume only after encode in its original frame; it is not a committed front/history parameter snapshot. */
  get samplingUniformSlot(): UniformPageSlot {
    this._active();
    return this._kernels.aerialPerspective!.slot;
  }
  /** Last actually submitted complete view, absent before first acceptance or after destroy. */
  get front(): AtmosphereViewOutput | undefined {
    const front = this._state.front;
    return front === undefined ? undefined : this._outputs[front.index];
  }
  /** Borrow only while the same original transaction remains active. */
  get currentFrame(): AtmosphereViewFrame | undefined {
    return this._start !== undefined && this._backend.frameActive ? this._frame : undefined;
  }
  /** Capture actual Camera numeric dependencies and select exact bounded Sky/AP reuse.
   * @param view Same Camera FrameView lent by the current Scene transaction.
   * @param width Actual physical viewport width.
   * @param height Actual physical viewport height.
   * @param light Current physical source snapshot/revision, excluding exposure.
   * @param requested Optional admitted configuration; only a matching medium may change this retained generation's artistic/display inputs.
   * @returns No value; prepares one synchronous frame loan without GPU encoding or proof publication.
   * @throws Error for overlapping/inactive ownership or unsupported physical observer.
   */
  beginFrame(
    view: FrameView,
    width: number,
    height: number,
    light: AtmosphereLightSnapshot,
    requested?: ResolvedAtmosphere
  ): void {
    this._active();
    if (this._start !== undefined || !this._backend.frameActive) {
      throw new Error('Atmosphere view requires one active original frame.');
    }
    this._start = this._backend.frameSubmissionSerial;
    this._encoded = false;
    const lease = this._lease!;
    const source = this._source;
    source.positionWC = view.positionWC;
    source.viewMatrix = view.viewMatrix;
    source.inverseProjection = view.inverseProjection;
    source.projectionKind =
      view.depthConvention === 'reverse-z-finite-orthographic' ? 'orthographic' : 'perspective';
    source.viewRevision = view.viewRevision;
    source.projectionRevision = view.projectionRevision;
    source.viewport.width = width;
    source.viewport.height = height;
    const capture = captureAtmosphereView(source, this._ellipsoid, lease.resolved.km, this._capture);
    this._capture = capture;
    const resolved =
      requested?.enabled && requested.mediumKey === lease.resolved.mediumKey ? requested : lease.resolved;
    this._plan = this._state.plan(capture, lease.generation, light.revision, resolved.solarGlow);
    if (
      this._packingCapture !== capture ||
      this._packingResolved !== resolved ||
      this._lightRevision !== light.revision
    ) {
      this._updateValues(capture, resolved, light);
      this._packingResolved = resolved;
      this._lightRevision = light.revision;
      this._parametersDirty = true;
    }
    this._frame!.output = this._outputs[this._plan.combination.index]!;
    this._frame!.view = capture;
  }
  /** Encode the complete current Sky/AP/horizon response in one native compute pass when needed.
   * @param encoder Original Scene transaction encoder; no submit/finish/wait occurs here.
   * @returns No value; unchanged frames perform no uniform packing, native pass or resource creation.
   * @throws Error for missing/repeated frame, retirement or actual native encoding failure.
   */
  encode(encoder: GPUCommandEncoder, timestampWrites?: GPUComputePassTimestampWrites): boolean {
    if (this._start === undefined || this._encoded || this._plan === undefined) {
      throw new Error('Atmosphere view frame is not open or was already encoded.');
    }
    const plan = this._plan;
    // queue.writeBuffer can execute before a failed submit. Returning to an already published A view then needs its correct sampling parameters even though A's LUT pixels need no dispatch.
    if (this._parametersDirty && !plan.aerialChanged) {
      this._writeUniform('aerialPerspective');
    }
    if (!plan.skyChanged && !plan.aerialChanged) {
      this._parametersDirty = false;
      this._encoded = true;
      return false;
    }
    const passDesc = this._pass as { timestampWrites?: GPUComputePassTimestampWrites | undefined };
    passDesc.timestampWrites = timestampWrites;
    let pass: GPUComputePassEncoder;
    try {
      pass = encoder.beginComputePass(this._pass);
    } finally {
      passDesc.timestampWrites = undefined;
    }
    try {
      pass.setBindGroup(0, this._empty!);
      pass.setBindGroup(3, this._empty!);
      if (plan.skyChanged) {
        this._dispatch(pass, 'skyView', this._pairs[plan.combination.skyIndex]!);
      }
      if (plan.aerialChanged) {
        const pair = this._pairs[plan.combination.aerialIndex]!;
        this._dispatch(pass, 'aerialPerspective', pair);
        if (pair.horizon !== undefined) {
          this._dispatch(pass, 'horizonPerspective', pair);
        }
      }
    } finally {
      pass.end();
    }
    this._parametersDirty = false;
    this._encoded = true;
    return true;
  }
  /**
   * @returns No value; only a fully encoded, actually accepted original submission commits view proofs. Independent callers can safely settle during failure cleanup.
   */
  endFrame(): void {
    if (this._start === undefined) {
      return;
    }
    const submitted = this._encoded && this._backend.frameSubmissionSerial !== this._start;
    this._start = undefined;
    this._encoded = false;
    this._state.settle(submitted);
    this._plan = undefined;
    if (submitted) {
      this.statistics.acceptedFrames++;
    } else {
      this.statistics.discardedFrames++;
    }
  }
  /**
   * @returns No value; retire view-owned pages/groups/textures and release the explicit medium lease, including after producer shutdown.
   * @throws Error while this view still participates in an unsettled frame.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    if (this._start !== undefined) {
      throw new Error('Settle the original frame before destroying its atmosphere view.');
    }
    this._destroyed = true;
    for (const group of this._groups) {
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    this._groups.length = 0;
    if (!this._backend.destroyed) {
      if (this._pages !== undefined) {
        this._backend.releaseUniformPageSet(this._pages);
      }
      for (const texture of this._textures) {
        this._backend.releaseTextureResource(texture);
      }
      if (this._sampler !== undefined) {
        this._backend.releaseSamplerResource(this._sampler);
      }
    }
    for (const pipeline of this._pipelines) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    if (this._lease !== undefined) {
      this._medium.releaseLease(this._lease);
    }
    this._lease = undefined;
    this._textures.length = 0;
    this._outputs.length = 0;
    this._pairs.length = 0;
    this._pipelines.length = 0;
    this._modules.length = 0;
    this._pages = undefined;
    this._frame = undefined;
    this._capture = undefined;
    this._packingCapture = undefined;
    this._sampler = undefined;
  }
  /**
   * @private Compile numerical families and fixed uniform sources at the native preparation boundary, then acquire all six/high-eight material bindings.
   * Modification: Codex,2026-10-31 — produce the physical column on each AP screen grid/proof; the spherical Sky pole must not spread its radiance over ground pixels.
   */
  private async _initialize(signal?: AbortSignal): Promise<void> {
    this._check(signal);
    const backend = this._backend;
    const lease = this._lease!;
    const quality = lease.resolved.quality;
    const packer = new UniformPacker({
      members: [
        ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
        { name: 'inverseProjection', type: 'mat4x4<f32>' },
        { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
      ],
    });
    this._sampler = backend.createSamplerResource({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      minFilter: 'linear',
      magFilter: 'linear',
      mipmapFilter: 'nearest',
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: 'filtering' },
        },
      ],
    });
    this._check(signal);
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
        },
      ],
    });
    this._check(signal);
    this._empty = await backend.createBindGroup({
      layout: empty.layout,
      entries: [{ binding: 0, resource: this._sampler }],
    });
    this._check(signal);
    this._writer = packer.createPreparedWriter(this._values);
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: 512,
      pageSlots: quality.horizonPerspective === undefined ? 2 : 3,
      label: 'MapZeta atmosphere current view uniforms',
    });
    this._check(signal);
    await this._prepareKernel('skyView', skyCode, '2d', 'rgba32float', empty, uniform, signal);
    await this._prepareKernel('aerialPerspective', aerialCode, '3d', 'rgba16float', empty, uniform, signal);
    if (quality.horizonPerspective !== undefined) {
      await this._prepareKernel(
        'horizonPerspective',
        horizonCode,
        '3d',
        'rgba16float',
        empty,
        uniform,
        signal
      );
    }
    this._check(signal);
    // Preserve at least the previous full-column XY budget in low/high quality;
    // borrowing low AP's16x24 grid alone introduces visible terminator steps.
    const columnSize = [
      Math.max(quality.skyView[0], quality.aerialPerspective[0]),
      // The lower half stores ground endpoints by incidence and azimuth, independently of the screen silhouette.
      2 * Math.max(quality.skyView[1], quality.aerialPerspective[1]),
    ];
    for (let index = 0; index < 2; index++) {
      const sky = this._createTexture('sky', quality.skyView, '2d', 'rgba32float');
      const physicalColumn = this._createTexture('physical column', columnSize, '2d', 'rgba32float');
      const aerial = this._createTexture('aerial', quality.aerialPerspective, '3d', 'rgba16float');
      const horizon =
        quality.horizonPerspective === undefined
          ? undefined
          : this._createTexture('horizon', quality.horizonPerspective, '3d', 'rgba16float');
      const pair: Pair = { sky, physicalColumn, aerial, horizon, bindings: {} };
      this._pairs.push(pair);
      pair.bindings.skyView = await this._prepareGroup(this._kernels.skyView!, sky, undefined, signal);
      pair.bindings.aerialPerspective = await this._prepareGroup(
        this._kernels.aerialPerspective!,
        aerial,
        physicalColumn,
        signal
      );
      if (horizon !== undefined) {
        pair.bindings.horizonPerspective = await this._prepareGroup(
          this._kernels.horizonPerspective!,
          horizon,
          undefined,
          signal
        );
      }
    }
    for (const combination of this._state.combinations) {
      const sky = this._pairs[combination.skyIndex]!;
      const aerial = this._pairs[combination.aerialIndex]!;
      this._outputs.push(
        Object.freeze({
          index: combination.index,
          generation: lease.generation,
          sky: sky.sky,
          physicalColumn: aerial.physicalColumn,
          aerial: aerial.aerial,
          horizon: aerial.horizon,
          sampler: this._sampler,
        })
      );
    }
    this._frame = {
      output: this._outputs[0]!,
      view: undefined as unknown as CapturedAtmosphereView,
      values: this._values,
      uniform: this._kernels.aerialPerspective!.slot,
    };
  }
  /**
   * @private Three genuine kernel families share the same uniform pages/layout and Backend caches; no view/resource values enter their source keys.
   * Modification: Codex,2026-10-31 — specialize4/8-node quadrature and the AP full-column budget at creation, without changing the512-byte uniform ABI.
   */
  private async _prepareKernel(
    kind: Kind,
    code: string,
    dimension: GPUTextureViewDimension,
    format: GPUTextureFormat,
    empty: BindGroupLayoutRecord,
    uniform: BindGroupLayoutRecord,
    signal?: AbortSignal
  ): Promise<void> {
    const backend = this._backend;
    const quality = this._lease!.resolved.quality;
    const source = await createShaderSource({
      id: 'mapzeta/atmosphere/' + kind,
      stage: 'compute',
      code: quadratureCode + '\n' + withAtmosphereViewGeometry(code),
      entryPoints: ['atmosphereComputeMain'],
    });
    this._check(signal);
    const module = await backend.shaderCompiler.acquireModule({ source });
    this._modules.push(module);
    this._check(signal);
    const entries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format, viewDimension: dimension },
      },
    ];
    if (kind === 'aerialPerspective') {
      entries.push({
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' },
      });
    }
    const material = await backend.bindGroupLayouts.getOrCreate({ entries });
    this._check(signal);
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, empty]);
    this._check(signal);
    const constants: Record<string, number> = {
      ATM_VOLUME_STEPS:
        kind === 'horizonPerspective' ? quality.horizonPerspective![3] : quality.aerialPerspective[3],
    };
    if (kind === 'aerialPerspective') {
      constants.ATM_COLUMN_STEPS = quality.skyView[2];
    }
    const pipeline = await backend.pipelineCompiler.acquireCompute({
      layout,
      compute: { module, entryPoint: 'atmosphereComputeMain', constants },
    });
    this._pipelines.push(pipeline);
    this._check(signal);
    const slot = this._pages!.allocate();
    this._kernels[kind] = {
      material,
      pipeline,
      slot,
      offsets: new Uint32Array([slot.offset]),
      write: this._pages!.prepareWriteAndUse(slot, this._writer!.bytes),
    };
  }
  /**
   * @private Register stable output identities; the AP kernel owns its matching full-column output.
   * Modification: Codex,2026-10-31 — bind AP and its physical screen column once; unchanged frames acquire no new native objects.
   */
  private async _prepareGroup(
    kernel: Kernel,
    output: AtmosphereViewTexture,
    physicalColumn: AtmosphereViewTexture | undefined,
    signal?: AbortSignal
  ): Promise<BindGroupRecord> {
    const lease = this._lease!;
    const backend = this._backend;
    const bindings = [
      { binding: 0, resource: backend.resources.get(lease.transmittance.view) },
      { binding: 1, resource: backend.resources.get(lease.multipleScattering.view) },
      { binding: 2, resource: backend.resources.get(output.view) },
    ];
    if (physicalColumn !== undefined) {
      bindings.push({ binding: 3, resource: backend.resources.get(physicalColumn.view) });
    }
    const group = await backend.bindGroups.getOrCreate({ layout: kernel.material, bindings });
    this._groups.push(group);
    this._check(signal);
    return group;
  }
  /**
   * @private Every successful parent is tracked before view creation, so partial native failures retire all acquired resources.
   */
  private _createTexture(
    name: string,
    size: readonly number[],
    dimension: '2d' | '3d',
    format: 'rgba16float' | 'rgba32float'
  ): AtmosphereViewTexture {
    const width = size[0]!;
    const height = size[1]!;
    const depth = dimension === '3d' ? size[2]! : 1;
    const texture = this._backend.createTextureResource({
      label: `MapZeta atmosphere ${name}`,
      size: { width, height, depthOrArrayLayers: depth },
      dimension,
      format,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this._textures.push(texture);
    return Object.freeze({
      texture,
      view: this._backend.createTextureView(texture, { dimension }),
      width,
      height,
      depth,
      format,
    });
  }
  /**
   * @private Only real view/light/config changes update the fixed uniform source; stable matrices/viewport retain their original packing addresses.
   */
  private _updateValues(
    capture: CapturedAtmosphereView,
    resolved: ResolvedAtmosphere,
    light: AtmosphereLightSnapshot
  ): void {
    const view = this._packingView;
    if (this._packingCapture !== capture) {
      view.observer = capture.observer;
      view.height = capture.height;
      view.mapScale = capture.mapScale;
      view.up = capture.up;
      view.tangentX = capture.tangentX;
      view.tangentY = capture.tangentY;
      view.orthographic = capture.orthographic;
      for (let index = 0; index < 16; index++) {
        this._projection[index] = capture.inverseProjection[index]!;
        this._rotation[index] = capture.inverseViewRotation[index]!;
      }
      for (let index = 0; index < 4; index++) {
        this._viewport[index] = capture.viewport[index]!;
      }
      this._packingCapture = capture;
    }
    createAtmosphereUniformValues(resolved, view, light, this._values);
  }
  /**
   * @private One admitted address per family prevents in-frame overwrites; prepared packing performs no shape/value validation or container allocation.
   * Modification: Codex,2026-10-31 — the AP dispatch covers both screen outputs; its physical column has at least the AP extent by construction.
   */
  private _dispatch(pass: GPUComputePassEncoder, kind: Kind, pair: Pair): void {
    const kernel = this._writeUniform(kind);
    const output =
      kind === 'skyView' ? pair.sky : kind === 'aerialPerspective' ? pair.physicalColumn : pair.horizon!;
    pass.setPipeline(kernel.pipeline.pipeline!);
    pass.setBindGroup(1, kernel.slot.bindGroup!, kernel.offsets);
    pass.setBindGroup(2, pair.bindings[kind]!.bindGroup!);
    const rows = kind === 'aerialPerspective' ? output.height / 2 : output.height;
    pass.dispatchWorkgroups(Math.ceil(output.width / 8), Math.ceil(rows / 8));
    if (kind === 'skyView') {
      this.statistics.skyViewDispatches++;
    } else if (kind === 'aerialPerspective') {
      this.statistics.aerialPerspectiveDispatches++;
    } else {
      this.statistics.horizonPerspectiveDispatches++;
    }
  }
  /**
   * @private Fixed family address/shape were admitted at creation. Repack only changed current inputs or an actual required dispatch, including a reverted view after failed submission.
   */
  private _writeUniform(kind: Kind): Kernel {
    const kernel = this._kernels[kind]!;
    const quality = this._lease!.resolved.quality;
    this._values.dispatch[0] = 0;
    this._values.dispatch[1] = 0;
    this._values.dispatch[2] =
      kind === 'skyView'
        ? quality.skyView[2]
        : kind === 'aerialPerspective'
          ? quality.aerialPerspective[3]
          : quality.horizonPerspective![3];
    this._values.dispatch[3] =
      kind === 'aerialPerspective' && this._plan !== undefined && !this._plan.lowerColumnChanged ? 1 : 0;
    this._writer!.write();
    kernel.write();
    return kernel;
  }
  /**
   * @private Awaited native work may complete after cancellation/device retirement; no late setup can become a usable view.
   */
  private _check(signal?: AbortSignal): void {
    this._active();
    if (signal?.aborted) {
      throw new DOMException('Atmosphere view preparation cancelled.', 'AbortError');
    }
  }
  /**
   * @private This is actual resource/transaction lifetime, not repeated parameter validation.
   */
  private _active(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Atmosphere view is destroyed or generation-stale.');
    }
  }
}
