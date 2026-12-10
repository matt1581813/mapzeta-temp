import { Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import type { Camera } from '../../scene/Camera.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import { StaticModelProgram } from '../model/StaticModelProgram.js';
import { ModelViewUniforms } from '../model/ModelViewUniforms.js';
import type { ModelProjectionUniform } from '../model/ModelViewUniforms.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import type { NativeRootGeometry } from './NativeRootGeometry.js';
import type { PreparedDrawBindings } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { NativeGeometryStreams } from './NativeGeometryPool.js';
import { NATIVE_RESOURCE_MAXIMUM_CLUSTERS } from '../../../shared/nanite/NativeProfileLimits.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { TemporalGeometry, TemporalIndexedDraw } from '../temporalReconstruction/TemporalGeometry.js';
import { rigidTemporalMaterialPolicy } from '../../../shared/materials/TemporalMaterialPolicy.js';

interface NativeRangeDraw extends IndexedDraw {
  positions: GPUBuffer;
  indices: GPUBuffer;
  indexCount: number;
  firstIndex: number;
}

interface TemporalPreparation {
  promise?: Promise<void>;
  record?: TemporalIndexedDraw;
}

/** First native-root opaque consumer. Reuses the actual model program/high-low coordinates and forwardOpaque pass. */
export class NativeRootPrimitive {
  private _destroyed = false;
  private readonly _commands: IndexedDraw[] = [];
  private _binding: PreparedDrawBindings | undefined;
  private _ranges:
    | {
        packets: NativeRangeDraw[][];
        commands: IndexedDraw[][];
        revisions: { value: number }[];
      }
    | undefined;
  private readonly _uniformRevision = { value: 0 };
  private _colorFormat: SurfaceColorFormat = 'presentation';
  private _temporal: TemporalGeometry | undefined;
  private _temporals: Map<TemporalGeometry, TemporalPreparation> | undefined;
  private _geometryToken = {};
  private _materialToken = {};
  private readonly _values = {
    color: [1, 1, 1, 1],
    anchorHigh: [0, 0, 0, 0],
    anchorLow: [0, 0, 0, 0],
  };
  /**
   * @private Native geometry remains a separate owner; this consumer owns only bindings/pages/program/depth.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _program: StaticModelProgram,
    private readonly _ownsProgram: boolean,
    private readonly _pages: UniformPageSet,
    private readonly _slot: UniformPageSlot,
    private readonly _projection: ModelProjectionUniform,
    private readonly _ownsPages: boolean,
    private readonly _view: ModelViewUniforms,
    private readonly _ownsView: boolean,
    private readonly _world: Matrix4,
    private readonly _color: readonly number[],
    private readonly _doubleSided: boolean,
    private readonly _mirrored: boolean,
    private readonly _blend: boolean
  ) {}

  /** Prepare one root's opaque material and immutable ECEF transform.
   * @param backend Existing Scene owner.
   * @param geometry Installed native output, borrowed until destroy.
   * @param modelMatrix UE-local metres to ECEF, including axis handedness correction and original component pose.
   * @param color Original unlit opaque RGBA.
   * @param doubleSided Actual material flag, not a guessed transparency policy.
   * @param blend Ordered source-over with read-only Reverse-Z depth;caller supplies actual surface order.
   * @param sharedPages Optional same-owner 48-byte static instance arena. The primitive owns its slot; the collection owns the arena.
   * @param sharedView Collection-owned raster View, prepared once before draw collection.
   * @param sharedProgram Collection-owned program for this View layout and blend mode. The primitive only releases its own bindings.
   * @returns Prepared root consumer, initially using the presentation surface contract.
   * @throws Native preparation failure after releasing partial owned resources.
   */
  static async create(
    backend: WebGPUBackend,
    geometry: Pick<NativeRootGeometry, 'positions' | 'indices' | 'indexCount'>,
    modelMatrix: Matrix4,
    color: readonly number[],
    doubleSided: boolean,
    blend = false,
    sharedPages?: UniformPageSet,
    sharedView?: ModelViewUniforms,
    sharedProgram?: StaticModelProgram
  ): Promise<NativeRootPrimitive> {
    const view = sharedView ?? (await ModelViewUniforms.create(backend));
    let program = sharedProgram;
    let pages = sharedPages;
    let slot: UniformPageSlot | undefined;
    let projection: ModelProjectionUniform | undefined;
    let primitive: NativeRootPrimitive | undefined;
    try {
      program ??= await StaticModelProgram.create(backend, blend, view.layout);
      pages ??= backend.createUniformPageSet({
        blockSize: 48,
        pageSlots: 1,
        label: 'native root placement',
      });
      slot = pages.allocate();
      projection = view.acquireProjection(modelMatrix);
      const m = modelMatrix;
      const mirrored =
        m[0]! * (m[5]! * m[10]! - m[9]! * m[6]!) -
          m[4]! * (m[1]! * m[10]! - m[9]! * m[2]!) +
          m[8]! * (m[1]! * m[6]! - m[5]! * m[2]!) <
        0;
      // Constructor establishes the stable numeric containers before native binding preparation.
      primitive = new NativeRootPrimitive(
        backend,
        program,
        sharedProgram === undefined,
        pages,
        slot,
        projection,
        sharedPages === undefined,
        view,
        sharedView === undefined,
        modelMatrix,
        color,
        doubleSided,
        mirrored,
        blend
      );
      primitive._values.color.splice(0, 4, ...color);
      encodePositionHighLow(
        modelMatrix[12]!,
        modelMatrix[13]!,
        modelMatrix[14]!,
        primitive._values.anchorHigh,
        primitive._values.anchorLow
      );
      // Numeric preparation belongs to the shared projection, not the first program's lifetime.
      projection.prepared ??= program.bindings.prepareUniform('modelProjection', {
        pages: view.modelPages,
        slot: projection.slot,
        values: projection.values,
        revision: projection.revision,
      });
      const bindings = await program.bindings.prepare({
        uniforms: {
          model: { pages, slot, values: primitive._values, revision: primitive._uniformRevision },
          modelProjection: projection.prepared,
        },
      });
      primitive._binding = bindings;
      primitive._commands[0] = {
        pipeline: program.pipeline(doubleSided, mirrored),
        bindings: view.combine(bindings),
        positions: geometry.positions,
        indices: geometry.indices,
        indexFormat: 'uint32',
        ...(blend ? { glassWinding: doubleSided ? 2 : mirrored ? 1 : 0 } : {}),
        indexCount: geometry.indexCount,
      };
      backend.prepareIndexedDepth(primitive);
      return primitive;
    } catch (error) {
      if (primitive?._binding !== undefined) {
        program!.bindings.release(primitive._binding);
      }
      if (slot !== undefined) {
        pages!.release(slot);
      }
      if (projection !== undefined) {
        view.releaseProjection(projection);
      }
      if (sharedPages === undefined && pages !== undefined) {
        backend.releaseUniformPageSet(pages);
      }
      if (sharedProgram === undefined) {
        program?.destroy();
      }
      if (sharedView === undefined) {
        view.destroy();
      }
      throw error;
    }
  }
  /** Prepare two bounded command slots sharing the existing model program, uniforms and BANK geometry.
   * @param backend Sole Scene Backend.
   * @param geometry Stable complete BANK positions/indices.
   * @param modelMatrix Static ECEF placement.
   * @param color Unlit material.
   * @param doubleSided Source material flag.
   * @param capacity Maximum merged index spans, derived from the admitted cluster count.
   * @param sharedPages Collection-owned placement arena; ranges share this primitive's single slot.
   * @param sharedView Collection-owned View; this primitive does not capture the camera when borrowing it.
   * @param sharedProgram Collection-owned program for this View layout and blend mode. The primitive only releases its own bindings.
   * @returns The original primitive owner with reusable CPU packets; no per-cut GPU buffer/program creation.
   * @throws Invalid creation capacity or actual existing native preparation failure.
   */
  static async createRanged(
    backend: WebGPUBackend,
    geometry: Pick<NativeRootGeometry, 'positions' | 'indices' | 'indexCount'>,
    modelMatrix: Matrix4,
    color: readonly number[],
    doubleSided: boolean,
    capacity: number,
    sharedPages?: UniformPageSet,
    sharedView?: ModelViewUniforms,
    sharedProgram?: StaticModelProgram
  ): Promise<NativeRootPrimitive> {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > NATIVE_RESOURCE_MAXIMUM_CLUSTERS) {
      throw new RangeError('Invalid native range capacity.');
    }
    const primitive = await this.create(
      backend,
      geometry,
      modelMatrix,
      color,
      doubleSided,
      sharedProgram?.blended ?? false,
      sharedPages,
      sharedView,
      sharedProgram
    );
    // Keep only actual high-water packets,not hundreds of thousands of worst-case objects at full-scene creation.
    const base = primitive._commands[0]!;
    const packets: NativeRangeDraw[][] = [new Array(capacity), new Array(capacity)];
    const commands: IndexedDraw[][] = [[], []];
    const revisions = [{ value: 0 }, { value: 0 }];
    for (let slot = 0; slot < 2; slot++) {
      packets[slot]![0] = {
        ...base,
        indexCount: 0,
        firstIndex: 0,
        bundleRange: commands[slot]!,
        bundleRevision: revisions[slot]!,
      };
    }
    primitive._ranges = { packets, commands, revisions };
    return primitive;
  }
  /**
   * @internal Fill only the noncommitted CPU packet slot at an actual cut change.
   * @param slot Transaction-selected slot0/1.
   * @param spans Prepared firstIndex/count pairs.
   * @param count Number of valid spans.
   * @param banks Optional stable physical stream identities; omitted for the fixed-address consumer.
   * @param bankIds Prepared BANK identity for each span, paired with banks.
   * @returns No value; all packet identities and material/uniform bindings remain reused.
   */
  stageRanges(
    slot: number,
    spans: Uint32Array,
    count: number,
    banks?: readonly NativeGeometryStreams[],
    bankIds?: Uint8Array
  ): void {
    this.invalidateGeometry();
    const commands = this._ranges!.commands[slot]!;
    const packets = this._ranges!.packets[slot]!;
    commands.length = 0;
    for (let i = 0; i < count; i++) {
      let draw = packets[i];
      if (draw === undefined) {
        draw = { ...this._commands[0]!, indexCount: 0, firstIndex: 0 };
        packets[i] = draw;
      }
      draw.firstIndex = spans[i * 2]!;
      draw.indexCount = spans[i * 2 + 1]!;
      if (banks !== undefined) {
        const geometry = banks[bankIds![i]!]!;
        draw.positions = geometry.positions;
        draw.indices = geometry.indices;
      }
      commands.push(draw);
    }
    // This owner alone changes range order/addresses; model and View groups have fixed commands.
    this._ranges!.revisions[slot]!.value++;
  }
  /**
   * @internal Borrow one current transaction slot through the same high/low/forwardOpaque consumer.
   * @param camera Actual Scene camera.
   * @param view Current raster view.
   * @param slot Prepared active/proposed slot.
   * @returns Retained command list; no packet or snapshot allocation occurs in a stable frame.
   */
  prepareRangeFrame(camera: Camera, view: FrameView, slot: number): readonly IndexedDraw[] {
    this.prepareFrame(camera, view);
    return this._ranges!.commands[slot]!;
  }

  /** Cold command-template loan; the View prepares the shared CPU-double projection before drawing. */
  borrowBaseDraw(): IndexedDraw {
    return this._commands[0]!;
  }

  /** Direct raster borrows the same fixed affine, ECEF anchor and unscaled material. */
  borrowClusterPlacement() {
    return {
      blend: this._blend,
      world: this._world,
      projection: this._projection,
      color: this._color,
      anchorHigh: this._values.anchorHigh,
      anchorLow: this._values.anchorLow,
      mode: this._doubleSided ? 3 : this._mirrored ? 2 : 1,
    };
  }

  prepareColorFormat(format: SurfaceColorFormat): Promise<void> {
    return this._program.prepareColorFormat(format);
  }

  adoptColorFormat(format: SurfaceColorFormat, scale: number): void {
    this._colorFormat = format;
    for (let channel = 0; channel < 3; channel++) {
      this._values.color[channel] = this._color[channel]! * scale;
    }
    this._uniformRevision.value++;
    if (this._temporals !== undefined) {
      this._materialToken = {};
      for (const { record } of this._temporals.values()) {
        if (record !== undefined) {
          record.materialToken = this._materialToken;
        }
      }
    }
    this._updateSurface();
  }

  prepareTemporal(owner: TemporalGeometry): Promise<void> {
    const temporals = (this._temporals ??= new Map());
    let preparation = temporals.get(owner);
    if (preparation === undefined) {
      preparation = {};
      temporals.set(owner, preparation);
      preparation.promise = this._createTemporalDraw(owner, preparation);
    }
    return preparation.promise!;
  }

  /** One placement owns one history contribution, even when its indices span several physical BANKs. */
  private async _createTemporalDraw(
    owner: TemporalGeometry,
    preparation: TemporalPreparation
  ): Promise<void> {
    let record: TemporalIndexedDraw;
    try {
      await this._program.prepareTemporal(owner.uniforms.layout);
      if (this._temporals?.get(owner) !== preparation) {
        return;
      }
      record = await owner.prepareDraw({
        pipeline: this._program.temporalPipeline(this._doubleSided, this._mirrored, this._colorFormat),
        world: this._world,
        policy: rigidTemporalMaterialPolicy,
        geometryToken: this._geometryToken,
        materialToken: this._materialToken,
      });
    } catch (error) {
      if (this._temporals?.get(owner) === preparation) {
        throw error;
      }
      return;
    }
    if (this._temporals?.get(owner) !== preparation) {
      owner.releaseDraw(record);
      return;
    }
    record.geometryToken = this._geometryToken;
    record.materialToken = this._materialToken;
    preparation.record = record;
  }

  adoptTemporal(owner: TemporalGeometry | undefined): void {
    this._temporal = owner;
    this._updateSurface();
  }

  releaseTemporal(owner: TemporalGeometry): void {
    const record = this._temporals?.get(owner)?.record;
    this._temporals?.delete(owner);
    if (this._temporal === owner) {
      this.adoptTemporal(undefined);
    }
    if (record !== undefined) {
      owner.releaseDraw(record);
    }
  }

  /** Residency/cut publication can change the geometry represented by the same draw packet. */
  invalidateGeometry(): void {
    if (this._temporals === undefined) {
      return;
    }
    this._geometryToken = {};
    for (const { record } of this._temporals.values()) {
      if (record !== undefined) {
        record.geometryToken = this._geometryToken;
      }
    }
  }

  private _updateSurface(): void {
    const base = this._commands[0]!;
    base.pipeline = this._program.pipeline(this._doubleSided, this._mirrored, this._colorFormat);
    base.temporal = undefined;
    base.temporalColorOnly = undefined;
    if (this._temporal !== undefined) {
      const pipeline = this._program.temporalPipeline(this._doubleSided, this._mirrored, this._colorFormat);
      if (this._blend) {
        base.temporalColorOnly = pipeline;
      } else {
        const record = this._temporals!.get(this._temporal)!.record!;
        record.pipeline = pipeline;
        base.temporal = record;
      }
    }
    if (this._ranges !== undefined) {
      for (let slot = 0; slot < this._ranges.packets.length; slot++) {
        for (const draw of this._ranges.packets[slot]!) {
          if (draw !== undefined) {
            draw.pipeline = base.pipeline;
            draw.temporal = base.temporal;
            draw.temporalColorOnly = base.temporalColorOnly;
          }
        }
        this._ranges.revisions[slot]!.value++;
      }
    }
  }

  /**
   * @param camera Authoritative Scene camera.
   * @param view Current raster view, including jitter when the Scene has adopted TAA.
   * @returns Same retained draw array. Static instance data stays fixed; a standalone primitive updates its owned View here.
   */
  prepareFrame(camera: Camera, view: FrameView = camera.frameView): readonly IndexedDraw[] {
    if (this._destroyed) {
      return this._commands;
    }
    if (this._ownsView) {
      this._view.prepareFrame(view);
    }
    return this._commands;
  }
  /**
   * @returns No value; release consumer leases before its geometry owner retires.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    if (this._temporals !== undefined) {
      for (const owner of this._temporals.keys()) {
        this.releaseTemporal(owner);
      }
    }
    if (this._binding !== undefined) {
      this._program.bindings.release(this._binding);
    }
    this._binding = undefined;
    this._commands.length = 0;
    if (this._ranges !== undefined) {
      for (const commands of this._ranges.commands) {
        commands.length = 0;
      }
      for (const packets of this._ranges.packets) {
        packets.length = 0;
      }
      this._ranges = undefined;
    }
    this._backend.releaseIndexedDepth(this);
    this._pages.release(this._slot);
    this._view.releaseProjection(this._projection);
    if (this._ownsPages) {
      this._backend.releaseUniformPageSet(this._pages);
    }
    if (this._ownsProgram) {
      this._program.destroy();
    }
    if (this._ownsView) {
      this._view.destroy();
    }
  }
}
