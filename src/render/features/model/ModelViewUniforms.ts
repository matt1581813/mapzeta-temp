import { Cartesian3, Matrix4 } from '@cesium/core';
import { writeModelProjection } from './writeModelProjection.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import { UniformPacker } from '../../gpu/uniforms/UniformPacker.js';
import { DrawBindingCompiler } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { PreparedDrawBindings, PreparedGroupCommand } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import { SurfacePassBindings } from '../../pipeline/SurfacePassBindings.js';

interface ViewValues {
  readonly relativeViewProjection: Float64Array;
  readonly cameraHigh: number[];
  readonly cameraLow: number[];
}

/** A native instance borrows this exact-linear projection; placement/high-low and color remain instance-owned. */
export interface ModelProjectionUniform {
  readonly linear: Float64Array;
  readonly slot: UniformPageSlot;
  readonly values: { readonly mvp: Float64Array };
  readonly revision: { value: number };
  prepared: ReturnType<DrawBindingCompiler['prepareUniform']> | undefined;
}

interface SharedProjection extends ModelProjectionUniform {
  references: number;
}

/** One collection's raster View owns group 1; each model retains its own group-0 instance slot. */
export class ModelViewUniforms {
  readonly command: PreparedGroupCommand;
  private _source: FrameView | undefined;
  private _viewRevision = -1;
  private _projectionRevision = -1;
  private _destroyed = false;
  private readonly _projections: SharedProjection[] = [];

  private constructor(
    private readonly _backend: WebGPUBackend,
    readonly layout: BindGroupLayoutRecord,
    readonly viewSlot: UniformPageSlot,
    readonly modelPages: UniformPageSet,
    private readonly _pages: UniformPageSet,
    private readonly _compiler: DrawBindingCompiler,
    private readonly _binding: PreparedDrawBindings,
    private readonly _values: ViewValues,
    private readonly _revision: { value: number }
  ) {
    this.command = _binding.bindGroups[1]!;
  }

  /** Prepare the actual View layout, fixed CPU containers and one 96-byte GPU slot on the sole Scene owner. */
  static async create(backend: WebGPUBackend): Promise<ModelViewUniforms> {
    let pages: UniformPageSet | undefined;
    let modelPages: UniformPageSet | undefined;
    let compiler: DrawBindingCompiler | undefined;
    try {
      const layout = await backend.bindGroupLayouts.getOrCreate({
        entries: [{ binding: 0, visibility: 1, buffer: { type: 'uniform', minBindingSize: 96 } }],
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const packer = new UniformPacker({
        members: [
          { name: 'relativeViewProjection', type: 'mat4x4<f32>' },
          { name: 'cameraHigh', type: 'vec4<f32>' },
          { name: 'cameraLow', type: 'vec4<f32>' },
        ],
      });
      compiler = await DrawBindingCompiler.create(backend, {
        groups: [
          { layout: empty, bindings: [] },
          { layout, bindings: [{ binding: 0, name: 'view', packer }] },
          { layout: empty, bindings: [] },
          { layout: empty, bindings: [] },
        ],
      });
      pages = backend.createUniformPageSet({ blockSize: 96, pageSlots: 1, label: 'shared model view' });
      modelPages = backend.createUniformPageSet({
        blockSize: 64,
        pageSlots: 256,
        uploadMode: 'span',
        label: 'model view projections',
      });
      const slot = pages.allocate();
      const values = {
        relativeViewProjection: new Float64Array(16),
        cameraHigh: [0, 0, 0, 0],
        cameraLow: [0, 0, 0, 0],
      };
      const revision = { value: 0 };
      const binding = await compiler.prepare({ uniforms: { view: { pages, slot, values, revision } } });
      return new ModelViewUniforms(
        backend,
        layout,
        slot,
        modelPages,
        pages,
        compiler,
        binding,
        values,
        revision
      );
    } catch (error) {
      compiler?.destroy();
      if (pages !== undefined) {
        backend.releaseUniformPageSet(pages);
      }
      if (modelPages !== undefined) {
        backend.releaseUniformPageSet(modelPages);
      }
      throw error;
    }
  }

  /** Current raster View version, including camera identity and temporal jitter. */
  get revision(): number {
    return this._revision.value;
  }

  get jitterUv(): Float64Array | undefined {
    return this._source?.jitterUv;
  }

  /** Pack the submitted camera for use with that frame's occlusion pyramid. */
  packOcclusionView(out: Float32Array): void {
    out.set(this._values.relativeViewProjection, 0);
    out.set(this._values.cameraHigh, 16);
    out.set(this._values.cameraLow, 20);
  }

  /** Copy only a changed common raster View, including temporal jitter. */
  prepareFrame(view: FrameView): void {
    if (
      this._source === view &&
      this._viewRevision === view.viewRevision &&
      this._projectionRevision === view.projectionRevision
    ) {
      return;
    }
    for (let i = 0; i < 16; i++) {
      this._values.relativeViewProjection[i] = view.relativeViewProjection[i]!;
    }
    for (let i = 0; i < 3; i++) {
      this._values.cameraHigh[i] = view.positionHigh[i]!;
      this._values.cameraLow[i] = view.positionLow[i]!;
    }
    this._source = view;
    this._viewRevision = view.viewRevision;
    this._projectionRevision = view.projectionRevision;
    this._revision.value++;
    for (const projection of this._projections) {
      this._prepareProjection(projection);
    }
  }

  /** Acquire at instance creation only. Exact numeric equality shares rotation/scale, never translation or colors. */
  acquireProjection(modelMatrix: Matrix4): ModelProjectionUniform {
    const linear = Matrix4.setTranslation(modelMatrix, Cartesian3.ZERO, new Matrix4());
    for (const projection of this._projections) {
      let i = 0;
      while (i < 16 && projection.linear[i] === linear[i]) i++;
      if (i === 16) {
        projection.references++;
        return projection;
      }
    }
    const projection: SharedProjection = {
      linear: Float64Array.from(linear),
      slot: this.modelPages.allocate(),
      values: { mvp: new Float64Array(16) },
      revision: { value: 0 },
      prepared: undefined,
      references: 1,
    };
    this._prepareProjection(projection);
    this._projections.push(projection);
    return projection;
  }

  /** Release after the instance's binding leases. Page retirement still waits for the actual encoder to settle. */
  releaseProjection(projection: ModelProjectionUniform): void {
    const index = this._projections.indexOf(projection as SharedProjection);
    const shared = this._projections[index]!;
    shared.references--;
    if (shared.references === 0) {
      this._projections.splice(index, 1);
      this.modelPages.release(shared.slot);
    }
  }

  /** All draws share this one versioned writer inside the existing uniform transaction. */
  writeUniforms(): void {
    this._binding.writeUniforms();
  }

  /** The caller retains the original instance binding for release; this object borrows both groups. */
  combine(instance: PreparedDrawBindings): PreparedDrawBindings {
    return new ModelViewBindings(instance, this);
  }

  /** Retire after all instance consumers; the Backend handles active-encoder deferral. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._projections.length = 0;
    this._compiler.destroy();
    this._backend.releaseUniformPageSet(this._pages);
    this._backend.releaseUniformPageSet(this.modelPages);
  }

  /** One CPU-double multiply per distinct linear transform, preserving the original packing and submit transaction. */
  private _prepareProjection(projection: SharedProjection): void {
    writeModelProjection(this._values.relativeViewProjection, projection.linear, projection.values.mvp);
    projection.revision.value++;
  }
}

/** Existing surface composition with one shared View writer and independently owned instance data. */
class ModelViewBindings extends SurfacePassBindings {
  constructor(
    instance: PreparedDrawBindings,
    private readonly _view: ModelViewUniforms
  ) {
    super(instance, _view);
  }
  override writeUniforms(): void {
    this._view.writeUniforms();
    super.writeUniforms();
  }
}
