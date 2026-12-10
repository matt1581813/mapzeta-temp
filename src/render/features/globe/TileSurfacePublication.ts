import { Cartesian3, Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import type { DrawBindingCompiler, PreparedDrawBindings } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { EllipsoidSurfaceDraw } from './EllipsoidSurfaceTile.js';
import { SurfacePassBindings } from '../../pipeline/SurfacePassBindings.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import type { TemporalGeometry, TemporalIndexedDraw } from '../temporalReconstruction/TemporalGeometry.js';
import type { TemporalTileState } from '../temporalReconstruction/TemporalSurfaceState.js';
import { staticTemporalMaterialPolicy } from '../../../shared/materials/TemporalMaterialPolicy.js';

const translationScratch = new Cartesian3();
export type TileSurfaceKind = 'terrain' | 'fill';
interface TemporalPreparation {
  promise: Promise<void>;
  record: TemporalIndexedDraw | undefined;
}

/** One staged or committed tile publication. Native terrain and temporary fill share the actual surface ABI and uniform storage. */
export class TileSurfacePublication {
  /** Resource-free identity changes on real native/fill geometry publication,including borrowed uniforms. */
  readonly identity = {};
  private readonly _temporals = new Map<TemporalGeometry, TemporalPreparation>();
  /** Source normals stay with the CPU mesh; these retained arrays hold the last GPU contents and next edge preparation. */
  normals: GPUBuffer | undefined;
  normalValues: Float32Array<ArrayBuffer> | undefined;
  normalWork: Float32Array<ArrayBuffer> | undefined;
  positions: GPUBuffer | undefined;
  private _indices: GPUBuffer | undefined;
  private _slot: UniformPageSlot | undefined;
  private _bindings: PreparedDrawBindings | undefined;
  private _ownsUniforms = true;
  private _destroyed = false;
  private _indexCount = 0;
  draw: EllipsoidSurfaceDraw | undefined;
  /**
   * @param owner Actual pending/current extent owner.
   * @param pipeline Prepared matching current surface variant.
   * @param tile Actual tile-wide reactive state shared with imagery.
   * @param material Resource-free current base-color identity.
   * @returns Shared native readiness;retired publications cannot publish late readers.
   * @throws An actual still-owned native preparation error.
   */
  prepareTemporal(
    owner: TemporalGeometry,
    pipeline: GPURenderPipeline,
    tile: TemporalTileState,
    material: object
  ): Promise<void> {
    let pending = this._temporals.get(owner);
    if (pending === undefined) {
      pending = { promise: undefined as unknown as Promise<void>, record: undefined };
      this._temporals.set(owner, pending);
      pending.promise = this._prepareTemporal(owner, pipeline, tile, material, pending);
    }
    return pending.promise;
  }
  /**
   * @param owner Complete matching owner,or Off.
   * @returns No value;no allocation occurs at actual publication.
   */
  adoptTemporal(owner: TemporalGeometry | undefined): void {
    if (this.draw !== undefined) {
      this.draw.command.temporal = owner === undefined ? undefined : this._temporals.get(owner)!.record;
    }
  }
  /**
   * @param pipeline Complete newly adopted color/lighting variant.
   * @returns No value;retain every existing geometry/uniform reader.
   */
  selectTemporalPipeline(pipeline: GPURenderPipeline): void {
    for (const pending of this._temporals.values()) {
      if (pending.record !== undefined) {
        pending.record.pipeline = pipeline;
      }
    }
  }
  /**
   * @param owner Cancelled/unbound actual extent.
   * @returns No value;remove its candidate proof before native preparation can finish.
   */
  releaseTemporal(owner: TemporalGeometry): void {
    const pending = this._temporals.get(owner);
    if (pending === undefined) {
      return;
    }
    this._temporals.delete(owner);
    if (pending.record !== undefined) {
      if (this.draw?.command.temporal === pending.record) {
        this.draw.command.temporal = undefined;
      }
      owner.releaseDraw(pending.record);
    }
  }
  /**
   * @param backend Sole Scene device.
   * @param pages Surface uniform owner.
   * @param compiler Prepared surface ABI.
   * @param pipeline Actual shared surface pipeline.
   * @param sharedIndices Native terrain's shared index buffer.
   * @param sharedIndexCount Its admitted count.
   * @param kind Geometry ownership role.
   */
  constructor(
    private readonly backend: WebGPUBackend,
    private readonly pages: UniformPageSet,
    private readonly compiler: DrawBindingCompiler,
    private readonly pipeline: GPURenderPipeline,
    private readonly sharedIndices: GPUBuffer,
    private readonly sharedIndexCount: number,
    readonly kind: TileSurfaceKind
  ) {}

  /**
   * @param vertices Owned received XYZ/UV data.
   * @param indices Real DEM/fill topology, absent for original shared ellipsoid terrain.
   * @param previous Current publication whose uniforms can be borrowed.
   * @param normals Optional Resource-prepared ECEF normals; retain separate source/display/work storage.
   * @returns No value; buffer and uniform-page allocation both stay in the existing Scene preparation budget.
   * @throws Native allocation/write errors, retaining partial ownership for destroy.
   */
  createGeometry(
    vertices: Float32Array<ArrayBuffer>,
    indices: Uint16Array<ArrayBuffer> | undefined,
    previous: TileSurfacePublication | undefined,
    normals?: Float32Array<ArrayBuffer>
  ): void {
    const positions = (this.positions = this.backend.createBufferResource({
      size: vertices.byteLength,
      usage: GPUBufferUsage.VERTEX,
      mappedAtCreation: true,
    }));
    new Float32Array(positions.getMappedRange()).set(vertices);
    positions.unmap();
    if (normals !== undefined) {
      this.normalValues = normals.slice();
      this.normalWork = normals.slice();
      const buffer = (this.normals = this.backend.createBufferResource({
        size: normals.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true,
      }));
      new Float32Array(buffer.getMappedRange()).set(normals);
      buffer.unmap();
    }
    if (indices !== undefined) {
      const buffer = (this._indices = this.backend.createBufferResource({
        size: Math.ceil(indices.byteLength / 4) * 4,
        usage: GPUBufferUsage.INDEX,
        mappedAtCreation: true,
      }));
      new Uint16Array(buffer.getMappedRange()).set(indices);
      buffer.unmap();
      this._indexCount = indices.length;
    } else {
      this._indexCount = this.sharedIndexCount;
    }
    if (previous === undefined) {
      this._slot = this.pages.allocate();
    }
  }
  /**
   * Prepare one complete draw, borrowing unchanged uniforms when replacing existing geometry.
   * @param previous Current publication, which remains drawable throughout preparation.
   * @param color Current admitted base color; refreshed again at atomic commit.
   * @returns False after actual owner destruction during asynchronous native binding preparation.
   * @throws Native binding errors; caller retires this staged publication.
   */
  async prepareDraw(
    previous: TileSurfacePublication | undefined,
    color: readonly number[]
  ): Promise<boolean> {
    let world: Matrix4;
    let mvp: Matrix4;
    let values: EllipsoidSurfaceDraw['values'];
    if (previous !== undefined) {
      this._slot = previous._slot;
      this._bindings = previous._bindings;
      this._ownsUniforms = false;
      const draw = previous.draw!;
      world = draw.world;
      mvp = draw.mvp;
      values = draw.values;
    } else {
      // Prepared writers capture vector identities once. Retain private mutable
      // color storage across config edits and native/fill replacement.
      world = new Matrix4();
      mvp = new Matrix4();
      values = {
        mvp: new Float64Array(16),
        color: Array.from(color),
        center: [0, 0, 0, 0],
        anchorHigh: [0, 0, 0, 0],
        anchorLow: [0, 0, 0, 0],
        cameraHigh: [0, 0, 0, 0],
        cameraLow: [0, 0, 0, 0],
      };
      const bindings = await this.compiler.prepare({
        uniforms: { surface: { pages: this.pages, slot: this._slot, values } },
      });
      // Destruction may occur while the real native bind group is being prepared. The staged slot/buffers have already retired; release only this late binding result.
      if (this._destroyed) {
        this.compiler.release(bindings);
        return false;
      }
      this._bindings = bindings;
    }
    // Replacement borrows the complete prepared wrapper as well as its numeric
    // groups. The owner changes its pass profile only at the actual commit.
    const bindings =
      previous === undefined ? new SurfacePassBindings(this._bindings!) : previous.draw!.command.bindings;
    this.draw = {
      world,
      mvp,
      values,
      viewRevision: -1,
      projectionRevision: -1,
      command: {
        pipeline: this.pipeline,
        bindings,
        positions: this.positions!,
        ...(this.normals === undefined ? {} : { normals: this.normals }),
        indices: this._indices ?? this.sharedIndices,
        indexFormat: 'uint16',
        indexCount: this._indexCount,
      },
    };
    return true;
  }
  /**
   * @param previous Replaced publication.
   * @param center Real new RTC center.
   * @param color Latest admitted color.
   * @returns No value; transfer shared-uniform ownership and update retained values only at atomic commit. Modification: Codex, 2026-10-30; update the existing color vector captured by the prepared uniform writer.
   */
  commit(
    previous: TileSurfacePublication | undefined,
    center: readonly [number, number, number],
    color: readonly number[]
  ): void {
    if (!this._ownsUniforms) {
      previous!._ownsUniforms = false;
      this._ownsUniforms = true;
    }
    const draw = this.draw!;
    translationScratch.x = center[0];
    translationScratch.y = center[1];
    translationScratch.z = center[2];
    Matrix4.fromTranslation(translationScratch, draw.world);
    for (let index = 0; index < 4; index++) {
      draw.values.color[index] = color[index]!;
    }
    for (let index = 0; index < 3; index++) {
      draw.values.center[index] = center[index]!;
    }
    encodePositionHighLow(center[0], center[1], center[2], draw.values.anchorHigh, draw.values.anchorLow);
    draw.viewRevision = -1;
    draw.projectionRevision = -1;
  }
  /** Retire owned staged/committed resources once, including cancellation before an async binding returns.
   * @returns No value; borrowed uniforms remain with the current publication.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const owner of this._temporals.keys()) {
      this.releaseTemporal(owner);
    }
    if (this._ownsUniforms) {
      if (this._bindings !== undefined) {
        this.compiler.release(this._bindings);
      }
      if (this._slot !== undefined) {
        this.pages.release(this._slot);
      }
    }
    this._bindings = undefined;
    this._slot = undefined;
    this.draw = undefined;
    if (this.positions !== undefined) {
      this.backend.releaseBufferResource(this.positions);
      this.positions = undefined;
    }
    if (this.normals !== undefined) {
      this.backend.releaseBufferResource(this.normals);
      this.normals = undefined;
      this.normalValues = undefined;
      this.normalWork = undefined;
    }
    if (this._indices !== undefined) {
      this.backend.releaseBufferResource(this._indices);
      this._indices = undefined;
    }
  }
  /**
   * @private Actual publication/extent retirement can cross an awaited native reader;release late results without reviving the publication.
   */
  private async _prepareTemporal(
    owner: TemporalGeometry,
    pipeline: GPURenderPipeline,
    tile: TemporalTileState,
    material: object,
    pending: TemporalPreparation
  ): Promise<void> {
    let record: TemporalIndexedDraw;
    try {
      record = await owner.prepareDraw({
        pipeline,
        world: this.draw!.world,
        policy: staticTemporalMaterialPolicy,
        tile,
        geometryToken: this.identity,
        materialToken: material,
      });
    } catch (error) {
      if (this._destroyed || this._temporals.get(owner) !== pending) {
        return;
      }
      throw error;
    }
    if (this._destroyed || this._temporals.get(owner) !== pending) {
      owner.releaseDraw(record);
      return;
    }
    pending.record = record;
  }
}
