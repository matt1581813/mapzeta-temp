import type { Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { Camera } from '../../scene/Camera.js';
import type { TemporalMaterialPolicy } from '../../../shared/materials/TemporalMaterialPolicy.js';
import { TemporalHistory } from './TemporalHistory.js';
import { TemporalJitter } from './TemporalJitter.js';
import { TemporalDrawUniforms } from './TemporalDrawUniforms.js';
import type { TemporalDrawBinding } from './TemporalDrawUniforms.js';
import {
  TemporalMaterialState,
  TemporalRigidState,
  TemporalSurfaceState,
  TemporalTileState,
} from './TemporalSurfaceState.js';
import { temporalBackground } from './shaders/temporalSurfaceEncoding.js';

/** Real prepared geometry contribution. Mutable tokens are replaced only at actual content/profile publication. */
export interface TemporalIndexedDraw {
  pipeline: GPURenderPipeline;
  readonly binding: TemporalDrawBinding;
  readonly pose: TemporalRigidState;
  readonly material: TemporalMaterialState;
  readonly world: Matrix4;
  readonly rigid: boolean;
  geometryToken: object;
  materialToken: object | undefined;
  compositionToken: object | undefined;
}
/** Actual preparation inputs;no previous draw list or GPU object is used as a history identity. */
export interface TemporalDrawOptions {
  readonly pipeline: GPURenderPipeline;
  readonly world: Matrix4;
  /** Implemented vertex-motion capability; distinct from the resource-free publication tokens below. */
  readonly policy: TemporalMaterialPolicy;
  readonly tile?: TemporalTileState;
  readonly geometryToken: object;
  readonly materialToken: object | undefined;
  readonly compositionToken?: object;
}

/** Same-pass geometry inputs and accepted numeric predecessor. The final temporal owner will also encode resolve before committing this history. */
export class TemporalGeometry {
  readonly history: TemporalHistory;
  readonly jitter: TemporalJitter;
  private readonly _ledger = new TemporalSurfaceState();
  private readonly _records = new Set<TemporalIndexedDraw>();
  private readonly _attachments: GPURenderPassColorAttachment[];
  private _timestamp = 0;
  private _exposure = 15;
  private _active = false;
  private _destroyed = false;
  private _generation = 0;
  private _convention: FrameView['depthConvention'] | undefined;
  /**
   * @private Keep the sole actual Camera/Backend and independently prepared fixed native storage.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _camera: Camera,
    readonly uniforms: TemporalDrawUniforms,
    history: TemporalHistory
  ) {
    this.history = history;
    this.jitter = new TemporalJitter(history);
    this._attachments = [
      undefined as unknown as GPURenderPassColorAttachment,
      {
        view: history.motion.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      },
      {
        view: history.surface.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: temporalBackground, b: 0, a: 0 },
      },
    ];
  }
  /**
   * @param backend Existing native frame owner.
   * @param camera Scene's unchanged public Camera.
   * @returns Complete unpublished fixed-extent geometry owner.
   * @throws Actual allocation/native error after partial rollback.
   */
  static async create(
    backend: WebGPUBackend,
    camera: Camera,
    extent: { readonly width: number; readonly height: number } = {
      width: backend.width,
      height: backend.height,
    }
  ): Promise<TemporalGeometry> {
    const history = new TemporalHistory(backend, extent);
    let uniforms: TemporalDrawUniforms | undefined;
    try {
      uniforms = await TemporalDrawUniforms.create(backend);
      const owner = new TemporalGeometry(backend, camera, uniforms, history);
      backend.prepareIndexedDepth(owner);
      return owner;
    } catch (error) {
      uniforms?.destroy();
      history.destroy();
      throw error;
    }
  }
  /**
   * @param exposureEV100 Already admitted current Scene physical exposure.
   * @returns No value;stable frame execution uses this numeric value directly.
   */
  setExposure(exposureEV100: number): void {
    this._exposure = exposureEV100;
  }
  /**
   * @param base Current unjittered public Camera loan.
   * @param timestamp Actual native render timestamp.
   * @returns Private borrowed raster view; no transaction or prior pose advances here.
   */
  prepareView(base: FrameView, timestamp: number): FrameView {
    if (this._generation !== this.history.generation || this._convention !== base.depthConvention) {
      this.jitter.reset();
    }
    this._generation = this.history.generation;
    this._convention = base.depthConvention;
    this._timestamp = timestamp;
    return this.jitter.prepare(base);
  }
  /**
   * @param options Actual feature-owned geometry/world/material tokens and fully prepared native variant.
   * 当前只接 static/rigid；未来形变生产者须提供上一 accepted 顶点/参数，不能用当前形变重算“前帧”。
   * @returns Owned fixed uniform reader,without publishing to any existing draw.
   * @throws Native preparation or actual owner retirement.
   */
  async prepareDraw(options: TemporalDrawOptions): Promise<TemporalIndexedDraw> {
    if (this._destroyed) {
      throw new Error('Temporal geometry is retired.');
    }
    const pose = new TemporalRigidState();
    const binding = await this.uniforms.prepare(pose);
    if (this._destroyed) {
      this.uniforms.release(binding);
      throw new Error('Temporal geometry retired during draw preparation.');
    }
    const record: TemporalIndexedDraw = {
      pipeline: options.pipeline,
      binding,
      pose,
      material: new TemporalMaterialState(options.tile ?? new TemporalTileState()),
      world: options.world,
      rigid: options.policy.motion === 'rigid',
      geometryToken: options.geometryToken,
      materialToken: options.materialToken,
      compositionToken: options.compositionToken,
    };
    this._records.add(record);
    return record;
  }
  /**
   * @param record Actual feature-owned temporal contribution.
   * @returns No value;retirement removes its reader and numeric predecessor without retaining an old command.
   */
  releaseDraw(record: TemporalIndexedDraw): void {
    if (!this._records.delete(record)) {
      return;
    }
    this.uniforms.release(record.binding);
  }
  /** Open the real native geometry transaction after draw collection has succeeded.
   * @param base Actual unjittered Camera view corresponding to this raster view.
   * @param draws Already collected real geometry commands;every admitted visible participant has completed native temporal preparation.
   * @returns No value; capture all batches before writing validity so lower changes invalidate every contribution of their tile.
   * 这里仅记录不透明表面的发布连续性和刚体前态；透明多层运动或水面反射历史不进入此 ledger。
   */
  beginFrame(base: FrameView, draws: readonly IndexedDraw[]): void {
    const near = this._camera.frustum.near;
    const far =
      base.depthConvention === 'reverse-z-finite-orthographic' ? this._camera.frustum.far : undefined;
    this.history.beginFrame(base, this.jitter.uv, this._timestamp, this._exposure, near, far);
    this._active = true;
    this._generation = this.history.generation;
    this._ledger.beginFrame(this.history.serial, this.history.id);
    // Adjacent BANK draws of a Native placement share one pose and one uniform slot.
    let previous: TemporalIndexedDraw | null = null;
    for (const draw of draws) {
      if (draw.temporalColorOnly !== undefined) {
        this.history.currentHasTranslucency = true;
        continue;
      }
      const temporal = draw.temporal!;
      if (temporal === previous) {
        continue;
      }
      previous = temporal;
      this._ledger.captureSurface(
        temporal.material,
        temporal.geometryToken,
        temporal.materialToken,
        temporal.compositionToken
      );
      this._ledger.captureRigid(temporal.pose, temporal.world, this.history, true, temporal.rigid);
    }
    previous = null;
    for (const draw of draws) {
      if (draw.temporalColorOnly !== undefined) {
        continue;
      }
      const temporal = draw.temporal!;
      if (temporal === previous) {
        continue;
      }
      previous = temporal;
      const tile = temporal.material.tile;
      if (
        tile.reactiveOwner !== -1 &&
        tile.reactiveFrame === temporal.material.queuedFrame &&
        tile.reactiveOwner === temporal.material.queuedOwner
      ) {
        temporal.pose.values.parameters[2] = 0;
      }
      temporal.binding.bindings.writeUniforms();
    }
  }
  /**
   * @param color Actual already prepared current opaque attachment.
   * @returns Same three-attachment descriptor array; no empty extra pass is added even with no geometry.
   */
  attachments(color: GPURenderPassColorAttachment): GPURenderPassColorAttachment[] {
    this._attachments[0] = color;
    return this._attachments;
  }
  /**
   * @param submitted Native serial advancement from the sole Backend.
   * @returns No value;only an accepted live owner advances roles,poses and the eight-phase sample.
   */
  endFrame(submitted: boolean): void {
    if (!this._active) {
      return;
    }
    this._active = false;
    this.history.settleFrame(submitted);
    this._ledger.settleFrame(submitted && !this._destroyed, this.history.serial);
    if (submitted && !this._destroyed) {
      this.jitter.commit();
    }
  }
  /**
   * @returns No value;detach the actual Backend reader before retiring bounded participants,uniforms and original six targets.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._backend.clearTemporalGeometry(this);
    this._attachments.length = 0;
    for (const record of this._records) {
      this.releaseDraw(record);
    }
    this.uniforms.destroy();
    this.history.destroy();
    this._backend.releaseIndexedDepth(this);
  }
}
