// Array composition and bounded material prefixes adapted from Cesium (Apache-2.0).
// Original references and native evaluation identity: artifacts/migration/imagerySurfaceDraw/reference.
import { prepareTerrainNormalVertex } from '../../gpu/shaderLibrary/prepareTerrainNormalVertex.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import { DrawBindingCompiler } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { PreparedDrawBindings } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { BindGroupRecord } from '../../gpu/shaders/BindGroupCache.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../gpu/shaders/PipelineLayoutCache.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import { ImageryColorProfile } from './ImageryColorProfile.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import { UniformPacker } from '../../gpu/uniforms/UniformPacker.js';
import {
  ImageryArrayCapacityError,
  type ImageryTextureArrayPool,
  type ImageryArraySource,
  type ImageryArrayResolution,
} from './ImageryTextureArrayPool.js';
import type { ImageryTileAssociation } from './ImageryTileMapping.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import vertexCode from './shaders/imagerySurfaceVertex.wgsl';
import fragmentCode from './shaders/imagerySurfaceFragment.wgsl';
import hdrFragmentCode from './shaders/imagerySurfaceHdrFragment.wgsl';
import unrealFragmentCode from './shaders/imagerySurfaceUnrealFragment.wgsl';
import physicalVertexCode from './shaders/imagerySurfacePhysicalVertex.wgsl';
import physicalFragmentCode from './shaders/imagerySurfacePhysicalFragment.wgsl';
import type { GlobeLightingUniforms } from '../../features/environment/lighting/GlobeLightingUniforms.js';
import type { ImageryColorSourceProvider, PreparedImageryColorSource } from './ImageryColorSource.js';
import { SurfacePassBindings } from '../../pipeline/SurfacePassBindings.js';
import type { Matrix4 } from '@cesium/core';
import type {
  TemporalGeometry,
  TemporalIndexedDraw,
} from '../../features/temporalReconstruction/TemporalGeometry.js';
import type { TemporalTileState } from '../../features/temporalReconstruction/TemporalSurfaceState.js';
import { TemporalDrawUniforms } from '../../features/temporalReconstruction/TemporalDrawUniforms.js';
import { TemporalSurfacePipeline } from '../../features/temporalReconstruction/TemporalSurfacePipeline.js';
import { getImageryBatchLayout, specializeImageryFragment } from './ImageryBatchLayout.js';
import { TextureMipmapGenerator } from '../../gpu/textures/TextureMipmapGenerator.js';
import compositeVertexCode from './shaders/imageryTileCompositeVertex.wgsl';
import compositeDisplayCode from './shaders/imageryTileCompositeFragment.wgsl';
import compositePhysicalCode from './shaders/imageryTileCompositePhysicalFragment.wgsl';
import type { ImageryBatchLayout } from './ImageryBatchLayout.js';
import { ImageryMaterialSlots, type ImageryMaterialSlot } from './ImageryMaterialSlots.js';
import { staticTemporalMaterialPolicy } from '../../../shared/materials/TemporalMaterialPolicy.js';
import {
  ImageryCompositeTargets,
  type ImageryCompositeFormat,
  type ImageryCompositeTarget,
  type ImageryCompositeTargetStatistics,
} from './ImageryCompositeTargets.js';

/** Read-only handle to one tile's already-submitted GPU precomposite texture for Terrain Nanite sampling. */
export interface ReadyTileImageryComposite {
  readonly texture: GPUTexture;
  readonly size: number;
  readonly format: ImageryCompositeFormat;
  readonly version: number;
}

const capacity = 256;
/** Composite key shared by the raw presentation and raw-FP16 contracts;gamma and linear colors key by their own token. */
const rawCompositeKey = Object.freeze({});
/** raw: original UNORM batches. gamma: the same batches decoded by the Cesium HDR gamma. linear: the color's derived linear batches (UE,and physical reflectance before lighting). */
type CompositeKind = 'raw' | 'gamma' | 'linear';
const premultipliedOver: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
};
const surfaceBuffers: GPUVertexBufferLayout[] = [
  { arrayStride: 20, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
  { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] },
];
/**
 * @param color Prepared contract,or the initial raw presentation.
 * @returns The composite family this contract displays.
 */
function _compositeKey(color: PreparedImageryColor | undefined): object {
  return color === undefined ||
    (color.format !== 'physical' && color.format !== 'unreal' && color.profile === undefined)
    ? rawCompositeKey
    : color;
}
/** Composite side = imagery texels spanning the tile,rounded to 64 and clamped to 64..512 (frozen plan imageryTilePrecomposite). */
function _compositeSize(images: readonly ImagerySurfaceImage[]): number {
  let texels = 0;
  for (const image of images) {
    const scale = image.mapping.translationAndScale;
    texels = Math.max(
      texels,
      Math.abs(scale[2]!) * image.source.width,
      Math.abs(scale[3]!) * image.source.height
    );
  }
  return Math.min(512, Math.max(64, Math.ceil(texels / 64) * 64));
}
/** One actual ready association in layer order. Configuration/selection owners validate alpha and layer identities. */
export interface ImagerySurfaceImage {
  readonly source: ImageryArraySource;
  readonly layerId: number;
  readonly alpha: number;
  readonly mapping: Pick<
    ImageryTileAssociation,
    'textureCoordinateRectangle' | 'translationAndScale' | 'useWebMercatorT'
  >;
}
/** Geometry and live MVP containers remain with the existing tile publication; this consumer owns only its UV/T and material data. */
export interface ImagerySurfaceInput {
  readonly command: Pick<IndexedDraw, 'positions' | 'normals' | 'indices' | 'indexFormat' | 'indexCount'>;
  readonly values: {
    readonly mvp: Float64Array<ArrayBuffer>;
    readonly color: readonly number[];
    readonly center: readonly number[];
    readonly anchorHigh: readonly number[];
    readonly anchorLow: readonly number[];
    readonly cameraHigh: readonly number[];
    readonly cameraLow: readonly number[];
  };
  readonly mesh: {
    readonly vertices: Float32Array<ArrayBuffer>;
    readonly webMercatorT: Float32Array<ArrayBuffer> | undefined;
  };
  /** Optional immutable geometry-publication identity. Reuse it only while UV/T are unchanged; omitting it preserves per-stage capture of mutable inputs. */
  readonly geometryToken?: object;
  readonly images: readonly ImagerySurfaceImage[];
  /** Actual terrain-owned continuity/world,required only when this real consumer participates in temporal reconstruction. */
  readonly temporal?: {
    readonly world: Matrix4;
    readonly tile: TemporalTileState;
    readonly geometryToken: object;
  };
}

/**
 * @private Finite actual fragment/layout families,selected only during structural preparation/adoption.
 */
function _temporalKey(color: PreparedImageryColor | undefined, capacity = 2): string {
  return (
    (color?.format === 'physical'
      ? 'physical.' + color.lighting!.variantKey
      : color?.profile !== undefined
        ? 'gamma.' + color.format
        : (color?.format ?? 'presentation')) +
    '.' +
    capacity
  );
}
/** Commands publish only after all native copies/bindings are prepared. Release revokes this private list. */
export interface PreparedImagerySurface {
  readonly commands: readonly IndexedDraw[];
}
/** For direct colors pipeline owns the capacity-2 representative. Temporal-only colors acquire their actual display or fallback.
 * Pipeline/profile ownership remains bounded by the caller's current/pending records.
 */
export interface PreparedImageryColor {
  readonly temporalOnly: boolean;
  readonly format: SurfaceColorFormat;
  readonly pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  readonly profile: ImageryColorProfile | undefined;
  readonly lighting: GlobeLightingUniforms | undefined;
}
interface Batch {
  sources: ImageryArraySource[];
  layerIds: number[];
  resolution: ImageryArrayResolution;
  layout: ImageryBatchLayout;
  material: ImageryMaterialSlot;
  parameters: Float32Array<ArrayBuffer>;
  binding: BindGroupRecord | undefined;
}
interface PipelineFamily {
  readonly pipelines: Map<number, PipelineHandle<GPURenderPipeline>>;
  readonly preparing: Map<number, Promise<PipelineHandle<GPURenderPipeline>>>;
  closed: boolean;
}
interface ColorPreparation {
  readonly linear: boolean;
  readonly signal: AbortSignal | undefined;
  readonly family: PipelineFamily;
  closed: boolean;
}
interface ColorVariant {
  batches: Batch[];
  leases: PreparedImageryColorSource[];
  promise: Promise<void> | undefined;
  closed: boolean;
}
interface TemporalPreparation {
  promise: Promise<void>;
  record: TemporalIndexedDraw | undefined;
  readonly aliases: Map<number, TemporalIndexedDraw>;
}
interface State {
  readonly inputs: readonly ImagerySurfaceImage[];
  readonly alphas: Float32Array<ArrayBuffer>;
  readonly packets: IndexedDraw[];
  readonly colors: Map<PreparedImageryColor, ColorVariant>;
  readonly temporalInput: ImagerySurfaceInput['temporal'];
  readonly temporals: Map<TemporalGeometry, TemporalPreparation>;
  temporalIdentity: object;
  selectedColor: PreparedImageryColor | undefined;
  published: boolean;
  receipt: PreparedImagerySurface;
  commands: IndexedDraw[];
  command: ImagerySurfaceInput['command'];
  values: ImagerySurfaceInput['values'];
  coordinates: GPUBuffer | undefined;
  coordinateToken: object | undefined;
  slot: UniformPageSlot | undefined;
  surface: PreparedDrawBindings | undefined;
  batches: Batch[];
  raw: ColorVariant | undefined;
  closed: boolean;
  preparing: Promise<void> | undefined;
  readonly composites: Map<object, Composite>;
  readonly compositing: Map<object, Promise<void>>;
}
/** One tile's GPU-precomposited imagery for one composite family: all ordered batches drawn once into this texture, then drawn on screen as a single command.
 * dirty/pending serialize re-composition after alpha changes; the texture is overwritten in queue order, so frames keep showing the previous result until the new submission.
 */
interface Composite {
  readonly state: State;
  readonly key: object;
  readonly kind: CompositeKind;
  readonly batches: readonly Batch[];
  readonly pipelines: readonly PipelineHandle<GPURenderPipeline>[];
  readonly profile: ImageryColorProfile | undefined;
  readonly target: ImageryCompositeTarget;
  command: IndexedDraw | undefined;
  dirty: boolean;
  pending: Promise<void> | undefined;
  error: unknown;
  requestedAt: number;
  queuedAt: number;
  version: number;
  closed: boolean;
}
/** Lazily prepared composite raster/display programs, shared by all tiles and retired with the owner. */
interface CompositeProgram {
  readonly empty: GPUBindGroup;
  readonly layout: BindGroupLayoutRecord;
  readonly compositeLayout: PipelineLayoutRecord;
  readonly displayLayout: PipelineLayoutRecord;
  readonly vertex: ShaderModuleHandle;
  readonly display: ShaderModuleHandle;
  readonly sampler: GPUSampler;
  readonly displays: Map<string, CompositeDisplay>;
  readonly displaysPreparing: Map<string, Promise<CompositeDisplay>>;
  readonly pipelines: Map<string, PipelineHandle<GPURenderPipeline>>;
  readonly preparing: Map<string, Promise<void>>;
}
/** One on-screen composite program per attachment/lighting family,with its lazily prepared TAA variant.
 * key: presentation format,'rgba16float' or 'physical.<atmosphere>'. lightingLayout/atmosphere are set only for physical lighting.
 */
interface CompositeDisplay {
  readonly key: string;
  readonly format: GPUTextureFormat;
  readonly lightingLayout: BindGroupLayoutRecord | undefined;
  readonly shaderCode: string | undefined;
  readonly shaderArguments: string;
  readonly pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  temporal: TemporalSurfacePipeline | undefined;
  temporalWork: Promise<void> | undefined;
}
/** Cold diagnostics only; never read inside a frame. Latencies are measured from "batches/residency/bindings ready" (requested) and from "queued for submission" to the actual submit. */
export interface ImageryCompositeStatistics {
  tiles: number;
  bytes: number;
  submissions: number;
  composited: number;
  failures: number;
  lastFailure: string | undefined;
  requestToSubmitTotal: number;
  requestToSubmitMax: number;
  queueToSubmitTotal: number;
  queueToSubmitMax: number;
}
interface SharedCoordinates {
  readonly buffer: GPUBuffer;
  readers: number;
}

/** Real array-backed surface commands in the existing opaque/overlay surface pass, with no per-frame resource preparation. */
export class ImagerySurfaceDraw {
  private readonly _generation: number;
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _states = new Map<PreparedImagerySurface, State>();
  /** Only live staged/published readers retain an entry; the last reader retires its actual native buffer. */
  private readonly _coordinates = new Map<object, SharedCoordinates>();
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _materialLayout: BindGroupLayoutRecord | undefined;
  private _compiler: DrawBindingCompiler | undefined;
  private _pages: UniformPageSet | undefined;
  private _destroyed = false;
  private _rawFloatingPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private readonly _rawFamily: PipelineFamily = { pipelines: new Map(), preparing: new Map(), closed: false };
  private readonly _rawFloatingPipelines = new Map<number, PipelineHandle<GPURenderPipeline>>();
  private readonly _materialModules = new Map<string, Promise<ShaderModuleHandle>>();
  private _layout: PipelineLayoutRecord | undefined;
  private _hdrLayout: PipelineLayoutRecord | undefined;
  private _hdrGroup: BindGroupLayoutRecord | undefined;
  private _hdrModule: Promise<ShaderModuleHandle> | undefined;
  private _color: PreparedImageryColor | undefined;
  private readonly _colors = new Map<PreparedImageryColor, ColorPreparation>();
  private _publicationRevision = 0;
  private _colorRevision = 0;
  private _unrealModule: Promise<ShaderModuleHandle> | undefined;
  private readonly _physicalModules = new Map<
    string,
    Promise<{ vertex: ShaderModuleHandle; fragment: ShaderModuleHandle }>
  >();
  private readonly _temporalOwners = new Set<TemporalGeometry>();
  // Only unpublished histories retain their destination color. Adopted histories follow the active color.
  private readonly _pendingTemporalColors = new Map<TemporalGeometry, PreparedImageryColor>();
  private _temporal: TemporalGeometry | undefined;
  private _temporalLayout: BindGroupLayoutRecord | undefined;
  private readonly _temporalPrograms = new Map<string, TemporalSurfacePipeline>();
  private readonly _temporalPreparing = new Map<string, Promise<TemporalSurfacePipeline>>();
  private readonly _mipmaps: TextureMipmapGenerator;
  private readonly _materials: ImageryMaterialSlots;
  private readonly _compositeTargets: ImageryCompositeTargets;
  private _compositeSetup: Promise<CompositeProgram> | undefined;
  private _compositeProgram: CompositeProgram | undefined;
  private _compositeQueue: Composite[] = [];
  private _compositeFlush: Promise<void> | undefined;
  private _compositeRevision = 0;
  /** Cold diagnostics of tile precomposition (count,VRAM,submissions,fallbacks,latency). */
  readonly compositeStatistics: ImageryCompositeStatistics = {
    tiles: 0,
    bytes: 0,
    submissions: 0,
    composited: 0,
    failures: 0,
    lastFailure: undefined,
    requestToSubmitTotal: 0,
    requestToSubmitMax: 0,
    queueToSubmitTotal: 0,
    queueToSubmitMax: 0,
  };
  /**
   * @returns Cold diagnostics of the pooled composite targets: created, reused and idle.
   */
  get compositeTargetStatistics(): ImageryCompositeTargetStatistics {
    return this._compositeTargets.statistics;
  }
  /**
   * @private Retain the existing Scene device and shared pool; no resource workers or presentation loops are created.
   */
  private readonly _physicalVertexCode: string;
  private readonly _physicalBuffers: GPUVertexBufferLayout[];
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _pool: ImageryTextureArrayPool,
    private readonly _colorSources?: ImageryColorSourceProvider,
    terrainNormals = false,
    private readonly _preferComposite = false
  ) {
    this._physicalVertexCode = terrainNormals
      ? prepareTerrainNormalVertex(physicalVertexCode)
      : physicalVertexCode;
    this._physicalBuffers = terrainNormals
      ? [
          ...surfaceBuffers,
          { arrayStride: 12, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x3' }] },
        ]
      : surfaceBuffers;
    this._generation = _backend.deviceGeneration;
    this._mipmaps = new TextureMipmapGenerator(_backend);
    this._materials = new ImageryMaterialSlots(_backend);
    this._compositeTargets = new ImageryCompositeTargets(_backend, this._mipmaps);
  }
  /**
   * @param backend Existing sole GPU owner.
   * @param pool Same-Scene array owner.
   * @returns Prepared static program/uniform owner.
   * @throws Actual native preparation failure after owned cleanup.
   */
  static async create(
    backend: WebGPUBackend,
    pool: ImageryTextureArrayPool,
    colorSources?: ImageryColorSourceProvider,
    terrainNormals = false,
    preferComposite = false
  ): Promise<ImagerySurfaceDraw> {
    const owner = new ImagerySurfaceDraw(backend, pool, colorSources, terrainNormals, preferComposite);
    try {
      await owner._initialize();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }

  /** Prepare a color-format/profile candidate while existing tiles keep their original commands and residency.
   * @param format Prepared presentation/Cesium-HDR/UE-radiance contract; both HDR contracts use the same floating attachment format.
   * @param gamma Already admitted native-Cesium gamma, or undefined for unchanged compatibility interpretation.
   * @param signal Actual pending-record cancellation.
   * @returns Owned complete pipeline/profile token; adopt synchronously with its matching attachments.
   * @throws Native preparation, cancellation or retired-owner errors, after partial/late cleanup.
   */
  async prepareColor(
    format: SurfaceColorFormat,
    gamma?: number,
    signal?: AbortSignal,
    lighting?: GlobeLightingUniforms
  ): Promise<PreparedImageryColor & { readonly pipeline: PipelineHandle<GPURenderPipeline> }>;
  async prepareColor(
    format: SurfaceColorFormat,
    gamma: number | undefined,
    signal: AbortSignal | undefined,
    lighting: GlobeLightingUniforms | undefined,
    temporalOnly: boolean
  ): Promise<PreparedImageryColor>;
  async prepareColor(
    format: SurfaceColorFormat,
    gamma?: number,
    signal?: AbortSignal,
    lighting?: GlobeLightingUniforms,
    temporalOnly = false
  ): Promise<PreparedImageryColor> {
    this._active();
    let profile: ImageryColorProfile | undefined;
    let pipeline: PipelineHandle<GPURenderPipeline> | undefined;
    try {
      let module = this._modules[1]!;
      let layout = this._layout!;
      let vertex = this._modules[0]!;
      if (temporalOnly) {
        this._temporalLayout ??= await TemporalDrawUniforms.getLayout(this._backend);
      } else if (format === 'physical') {
        const key = lighting!.variantKey;
        let work = this._physicalModules.get(key);
        if (work === undefined) {
          work = this._preparePhysicalModules(lighting!);
          this._physicalModules.set(key, work);
        }
        const modules = await work;
        this._active();
        module = modules.fragment;
        vertex = modules.vertex;
        layout = await this._backend.pipelineLayouts.getOrCreate([
          this._compiler!.layouts[0]!,
          lighting!.layout,
          this._materialLayout!,
          this._compiler!.layouts[3]!,
        ]);
      } else if (format === 'unreal') {
        this._unrealModule ??= this._prepareUnrealModule();
        module = await this._unrealModule;
        this._active();
      } else if (gamma !== undefined) {
        this._hdrModule ??= this._prepareHdrModule();
        module = await this._hdrModule;
        this._active();
        layout = this._hdrLayout!;
        profile = await ImageryColorProfile.create(this._backend, this._hdrGroup!, gamma, signal);
      }
      if (!temporalOnly) pipeline = await this._preparePipeline(format, module, layout, vertex);
      this._active();
      if (signal?.aborted) {
        throw new Error('Imagery color preparation was cancelled.');
      }
      // Codex,2026-11-02:raw FP16 is the ordinary imagery shader after the
      // UNORM accumulation fix. Retain exactly one producer-owned reference,
      // as for the original raw presentation shader,across HDR plan retirement.
      if (pipeline && format === 'hdr' && gamma === undefined && !this._rawFloatingPipelines.has(2)) {
        this._rawFloatingPipeline = pipeline.acquire();
        this._rawFloatingPipelines.set(2, this._rawFloatingPipeline);
      }
      const color = Object.freeze({ format, pipeline, profile, lighting, temporalOnly });
      // The gamma composites baked this profile's decode;an actual gamma change re-rasterizes them in place.
      if (profile !== undefined) {
        profile.changed = () => {
          for (const state of this._states.values()) {
            const composite = state.composites.get(color);
            if (composite !== undefined) {
              this._recomposite(composite);
            }
          }
        };
      }
      const preparation: ColorPreparation = {
        linear: format === 'physical' || format === 'unreal',
        signal,
        family: { pipelines: new Map(pipeline ? [[2, pipeline]] : []), preparing: new Map(), closed: false },
        closed: false,
      };
      if (!this._preferComposite && this._temporalOwners.size !== 0) {
        await this._prepareTemporalProgram(color);
      }
      this._colors.set(color, preparation);
      this._colorRevision++;
      try {
        let revision: number;
        do {
          revision = this._publicationRevision;
          // Composites never reject (failure keeps the batches);collecting them lets every tile share one composite submission.
          const composites: Promise<void>[] = [];
          for (const state of this._states.values()) {
            if (state.published) {
              try {
                if (preparation.linear) {
                  await this._deriveStateColor(state, color, preparation);
                } else {
                  await this._prepareRaw(state);
                }
                composites.push(this._ensureComposite(state, color));
                await this._prepareMaterialPipelines(state, color);
              } catch (error) {
                // Codex,2026-10-31:layer/LOD publication can retire this old tile
                // during a real source/binding await. Its variant already cleaned
                // up the late lease;continue preparing the live color contract.
                // A live tile failure or cancellation of the parent still fails.
                if (!state.closed || this._destroyed || preparation.closed || signal?.aborted) {
                  throw error;
                }
              }
            }
          }
          await Promise.all(composites);
        } while (revision !== this._publicationRevision);
        this._active();
        if (preparation.closed || signal?.aborted) {
          throw new DOMException('Imagery color preparation was cancelled.', 'AbortError');
        }
        return color;
      } catch (error) {
        this.releaseColor(color);
        profile = undefined;
        pipeline = undefined;
        throw error;
      }
    } catch (error) {
      profile?.destroy();
      if (pipeline !== undefined) {
        this._backend.pipelineCompiler.release(pipeline);
      }
      throw error;
    }
  }
  /** Apply at the caller's atomic attachment transition,including actual linear-source batches and awaited publications.
   * Modification: Codex,2026-11-01 — raw array readers exist only for a current/pending raw contract;canonical source pixels remain caller-owned.
   * @param color Complete renderer-local token;undefined is valid for the initial/raw contract. Cold restoration first prepares a presentation token.
   * @returns No value; geometry/UV/MVP and existing draw packets stay retained. Linear profiles select their already prepared source/material representation.
   */
  adoptColor(color: PreparedImageryColor | undefined): void {
    this._color = color;
    for (const state of this._states.values()) {
      if (state.published) {
        this._selectColor(state, color);
      }
    }
    this._releaseUnusedRaw();
  }
  /**
   * @param color Unused candidate or unbound previous token.
   * @returns True only for actual retirement, without affecting the current selection.
   */
  releaseColor(color: PreparedImageryColor): boolean {
    const preparation = this._colors.get(color);
    if (preparation === undefined) {
      return false;
    }
    preparation.closed = true;
    this._colors.delete(color);
    this._colorRevision++;
    for (const state of this._states.values()) {
      this._releaseComposite(state, color);
      const variant = state.colors.get(color);
      if (variant !== undefined) {
        this._releaseColorVariant(variant);
        state.colors.delete(color);
      }
    }
    this._releaseUnusedRaw();
    color.profile?.destroy();
    this._releasePipelineFamily(preparation.family);
    return true;
  }
  /**
   * @param owner Unpublished actual extent.
   * @returns Native readiness of all current and future material consumers,without replacing current drawing.
   * @throws Actual shader/binding/retirement error after candidate cleanup.
   */
  async prepareTemporal(owner: TemporalGeometry, target?: PreparedImageryColor): Promise<void> {
    this._temporalOwners.add(owner);
    if (target) this._pendingTemporalColors.set(owner, target);
    this._temporalLayout = owner.uniforms.layout;
    try {
      if (!this._preferComposite && target === undefined && this._color === undefined) {
        await this._prepareTemporalProgram(undefined);
      }
      // Existing composite displays need their TAA variants;a failure only keeps the batches selected under reconstruction.
      const program = this._compositeProgram;
      if (program !== undefined) {
        await Promise.all(
          Array.from(program.displays.values())
            .filter((display) => target === undefined || display.key === this._displayKey(target))
            .map((display) =>
              this._prepareDisplayTemporal(display).catch((error) => {
                this.compositeStatistics.failures++;
                this.compositeStatistics.lastFailure = String(error);
              })
            )
        );
      }
      if (!this._preferComposite) {
        for (const color of this._colors.keys()) await this._prepareTemporalProgram(color);
      }
      let revision: number;
      do {
        revision = this._publicationRevision;
        for (const state of this._states.values()) {
          if (state.published && state.inputs.length !== 0) {
            if (target === undefined && this._needsRaw() && this._color === undefined) {
              await this._prepareMaterialPipelines(state, undefined);
            }
            for (const color of this._colors.keys()) {
              await this._prepareMaterialPipelines(state, color);
            }
            await this._prepareStateTemporal(state, owner);
          }
        }
      } while (revision !== this._publicationRevision);
      this._active();
    } catch (error) {
      this.releaseTemporal(owner);
      throw error;
    }
  }
  /**
   * @param owner Complete extent,or Off.
   * @returns No value;the original packets and native material groups remain intact.
   */
  adoptTemporal(owner: TemporalGeometry | undefined): void {
    this._temporal = owner;
    if (owner) this._pendingTemporalColors.delete(owner);
    for (const state of this._states.values()) {
      if (state.published) {
        this._selectColor(state, state.selectedColor);
      }
    }
  }
  /**
   * @param owner Cancelled/unbound extent.
   * @returns No value;revoke pending preparation before releasing ready readers.
   */
  releaseTemporal(owner: TemporalGeometry): void {
    this._temporalOwners.delete(owner);
    this._pendingTemporalColors.delete(owner);
    if (this._temporal === owner) {
      this.adoptTemporal(undefined);
    }
    for (const state of this._states.values()) {
      const pending = state.temporals.get(owner);
      state.temporals.delete(owner);
      if (pending?.record !== undefined) {
        owner.releaseDraw(pending.record);
      }
    }
  }
  /**
   * @param prepared Actual published composition.
   * @returns Bare resource-free identity,including alpha/profile changes and disappeared tail batches.
   */
  temporalIdentity(prepared: PreparedImagerySurface): object {
    return this._states.get(prepared)!.temporalIdentity;
  }

  /**
   * Stage actual UV/T and material prefixes within the caller's existing GPU preparation window.
   * 修改信息：Codex，2026-11-02 — share UV/T only under the actual immutable geometry-publication token; generic mutable inputs still capture independently.
   * @param input Current tile geometry, stable MVP, original mesh and layer-ordered image associations. Caller retains source/geometry ownership until release.
   * @returns Owned receipt; commands remain empty until prepare completes. A third bank or the 256-entry capacity starts the next ordered batch.
   * @throws Actual ownership, bank-budget or native allocation failure, with partial consumer resources retired.
   */
  stage(input: ImagerySurfaceInput): PreparedImagerySurface {
    this._active();
    const commands: IndexedDraw[] = [];
    const receipt = Object.freeze({ commands });
    const state: State = {
      inputs: input.images,
      alphas: new Float32Array(input.images.length),
      packets: [],
      colors: new Map(),
      temporalInput: input.temporal,
      temporals: new Map(),
      temporalIdentity: {},
      selectedColor: undefined,
      published: false,
      receipt,
      commands,
      command: input.command,
      values: input.values,
      coordinates: undefined,
      coordinateToken: undefined,
      slot: undefined,
      surface: undefined,
      batches: [],
      raw: undefined,
      closed: false,
      preparing: undefined,
      composites: new Map(),
      compositing: new Map(),
    };
    this._states.set(receipt, state);
    for (let index = 0; index < input.images.length; index++) {
      state.alphas[index] = input.images[index]!.alpha;
    }
    try {
      if (input.images.length === 0) {
        return receipt;
      }
      const token = input.geometryToken;
      const shared = token === undefined ? undefined : this._coordinates.get(token);
      if (shared !== undefined) {
        shared.readers++;
        state.coordinates = shared.buffer;
        state.coordinateToken = token;
      } else {
        const vertices = input.mesh.vertices;
        const t = input.mesh.webMercatorT;
        const coordinates = new Float32Array((vertices.length / 5) * 3);
        for (let vertex = 0; vertex < coordinates.length / 3; vertex++) {
          coordinates[vertex * 3] = vertices[vertex * 5 + 3]!;
          coordinates[vertex * 3 + 1] = vertices[vertex * 5 + 4]!;
          coordinates[vertex * 3 + 2] = t === undefined ? vertices[vertex * 5 + 4]! : t[vertex]!;
        }
        state.coordinates = this._backend.createBufferResource({
          label: 'imagerySurface.coordinates',
          size: coordinates.byteLength,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        // Publish ownership before the native upload: the ordinary stage failure path must retire a partial first reader too.
        if (token !== undefined) {
          state.coordinateToken = token;
          this._coordinates.set(token, { buffer: state.coordinates, readers: 1 });
        }
        this._backend.device.queue.writeBuffer(state.coordinates, 0, coordinates);
      }
      state.slot = this._pages!.allocate();
      if (this._needsRaw()) {
        this._stageRaw(state);
      }
      return receipt;
    } catch (error) {
      this.release(receipt);
      throw error;
    }
  }

  /**
   * @param prepared Actual stage receipt.
   * @returns Completion after same-queue array copies and cached bindings; no GPU-idle wait and no new Scene frame.
   * @throws Actual preparation/retirement failure; never publishes a partial command list.
   */
  async prepare(prepared: PreparedImagerySurface): Promise<void> {
    const state = this._states.get(prepared);
    if (state === undefined) {
      throw new Error('Imagery surface receipt was released or is foreign.');
    }
    state.preparing ??= this._prepare(state);
    await state.preparing;
  }

  /**
   * Compare an ordinary collection's immutable sampling selection with its actual published material.
   * @internal Mapping records belong to the collection and are replaced,not mutated,when source mapping changes.
   * @param prepared This collection's live prepared receipt.
   * @param images Current layer-ordered ready sources and their admitted mapping/alpha values.
   * @param geometryToken Actual immutable terrain publication identity.
   * @returns True only when the existing GPU material already represents the selection;no allocation or native call.
   */
  matchesSelection(
    prepared: PreparedImagerySurface,
    images: readonly ImagerySurfaceImage[],
    geometryToken: object
  ): boolean {
    const state = this._states.get(prepared)!;
    if (state.coordinateToken !== geometryToken || state.inputs.length !== images.length) {
      return false;
    }
    for (let index = 0; index < images.length; index++) {
      const previous = state.inputs[index]!;
      const next = images[index]!;
      // Alpha setters already update the GPU words and this captured f32 value; compare those actual words rather than stale input metadata.
      if (
        previous.source !== next.source ||
        previous.layerId !== next.layerId ||
        state.alphas[index] !== Math.fround(next.alpha)
      ) {
        return false;
      }
      if (previous.mapping === next.mapping) {
        continue;
      }
      const left = previous.mapping;
      const right = next.mapping;
      if (left.useWebMercatorT !== right.useWebMercatorT) {
        return false;
      }
      for (let component = 0; component < 4; component++) {
        if (
          left.textureCoordinateRectangle[component] !== right.textureCoordinateRectangle[component] ||
          left.translationAndScale[component] !== right.translationAndScale[component]
        ) {
          return false;
        }
      }
    }
    return true;
  }
  /**
   * @param prepared Live owned receipt.
   * @param layerId Layer whose admitted alpha changed.
   * @param alpha Already validated alpha.
   * @returns No value; equal values do no write and stable binding identities are retained.
   * @throws Actual native upload or retired-owner failure.
   */
  setAlpha(prepared: PreparedImagerySurface, layerId: number, alpha: number): void {
    this._active();
    const state = this._states.get(prepared);
    if (state === undefined) {
      throw new Error('Imagery surface receipt was released or is foreign.');
    }
    const value = Math.fround(alpha);
    let changed = false;
    for (let index = 0; index < state.inputs.length; index++) {
      if (state.inputs[index]!.layerId === layerId && state.alphas[index] !== value) {
        state.alphas[index] = value;
        changed = true;
      }
    }
    this._setBatchAlpha(state.batches, layerId, value);
    for (const variant of state.colors.values()) {
      this._setBatchAlpha(variant.batches, layerId, value);
    }
    if (changed) {
      state.temporalIdentity = {};
      this._updateTemporalIdentity(state);
      for (const composite of state.composites.values()) {
        this._recomposite(composite);
      }
    }
  }
  /**
   * @param prepared Actual published tile receipt.
   * @returns Read-only handle to the tile's active precomposited texture when submitted and ready, or undefined.
   */
  getTileComposite(prepared: PreparedImagerySurface): ReadyTileImageryComposite | undefined {
    const state = this._states.get(prepared);
    if (state === undefined || state.closed || !state.published) {
      return undefined;
    }
    const composite = state.composites.get(_compositeKey(this._color));
    if (
      composite === undefined ||
      composite.closed ||
      composite.command === undefined ||
      composite.version === 0
    ) {
      return undefined;
    }
    return {
      texture: composite.target.texture,
      size: composite.target.size,
      format: composite.target.format,
      version: composite.version,
    };
  }
  /**
   * @param prepared Actual owned stage result.
   * @returns Whether this call retired it; source textures and terrain remain caller-owned. Late native preparations release their own acquired binding.
   * 修改信息：Codex，2026-11-02 — retire shared coordinates only when their last staged/published reader releases; never keep a zero-reader cache entry.
   */
  release(prepared: PreparedImagerySurface): boolean {
    const state = this._states.get(prepared);
    if (state === undefined) {
      return false;
    }
    this._states.delete(prepared);
    state.closed = true;
    state.commands.length = 0;
    state.packets.length = 0;
    for (const variant of state.colors.values()) {
      this._releaseColorVariant(variant);
    }
    state.colors.clear();
    for (const [owner, pending] of state.temporals) {
      if (pending.record !== undefined) {
        owner.releaseDraw(pending.record);
      }
    }
    state.temporals.clear();
    this._releaseComposites(state);
    if (state.raw !== undefined) {
      this._releaseColorVariant(state.raw);
    }
    if (state.surface !== undefined) {
      this._compiler!.release(state.surface);
    }
    if (state.coordinates !== undefined) {
      let retire = true;
      if (state.coordinateToken !== undefined) {
        const shared = this._coordinates.get(state.coordinateToken)!;
        retire = --shared.readers === 0;
        if (retire) {
          this._coordinates.delete(state.coordinateToken);
        }
      }
      if (retire) {
        this._backend.releaseBufferResource(state.coordinates);
      }
    }
    if (state.slot !== undefined) {
      this._pages!.release(state.slot);
    }
    return true;
  }
  /** Retire all staged/live draws and this program before the shared pool/Backend.
   * @returns No value; no GPU-idle wait or indefinite resource retention.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const state of this._states.values()) {
      this.release(state.receipt);
    }
    this._temporal = undefined;
    this._temporalOwners.clear();
    this._pendingTemporalColors.clear();
    for (const pipeline of this._temporalPrograms.values()) {
      pipeline.destroy();
    }
    this._temporalPrograms.clear();
    this._color = undefined;
    for (const color of this._colors.keys()) {
      this.releaseColor(color);
    }
    this._compiler?.destroy();
    if (this._pages !== undefined) {
      this._backend.releaseUniformPageSet(this._pages);
    }
    this._releasePipelineFamily(this._rawFamily);
    for (const pipeline of this._rawFloatingPipelines.values()) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    this._rawFloatingPipelines.clear();
    this._rawFloatingPipeline = undefined;
    this._compositeTargets.destroy();
    this._releaseCompositeProgram();
    this._materials.destroy();
    this._mipmaps.destroy();
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
    this._backend.releaseIndexedDepth(this);
  }

  /**
   * @private Only independent owner/device lifecycle is mutable after preparation; no stable configuration is revalidated.
   */
  private _active(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Imagery surface owner/device is retired.');
    }
  }
  /**
   * @private Actual current/pending raw readers alone require base array materials;called only at preparation/color transitions.
   */
  private _needsRaw(): boolean {
    if (this._color === undefined) {
      return true;
    }
    for (const preparation of this._colors.values()) {
      if (!preparation.linear) {
        return true;
      }
    }
    return false;
  }
  /**
   * @private Retire unused base materials,not source textures/mips. Existing pressure recovery reclaims their now-unpinned slots.
   */
  private _releaseUnusedRaw(): void {
    const rawComposite = this._needsRawComposite();
    const raw = this._needsRaw();
    if (rawComposite && raw) {
      return;
    }
    for (const state of this._states.values()) {
      if (state.published) {
        if (!rawComposite) {
          this._releaseComposite(state, rawCompositeKey);
        }
        if (!raw && state.raw !== undefined) {
          this._releaseColorVariant(state.raw);
          state.raw = undefined;
        }
      }
    }
  }
  /**
   * @private Stage the original ordered raw pixels once for actual current/pending readers;partial failure uses the ordinary variant cleanup.
   */
  private _stageRaw(state: State): ColorVariant {
    const raw: ColorVariant = { batches: state.batches, leases: [], promise: undefined, closed: false };
    state.raw = raw;
    this._stageBatches(raw, state.inputs);
    return raw;
  }
  /**
   * @private Share one raw native preparation across all raw/gamma contracts;the source pixels remain independent of linear mip/reprojection.
   */
  private _prepareRaw(state: State): Promise<void> {
    const raw = state.raw ?? this._stageRaw(state);
    raw.promise ??= this._prepareRawBatches(state, raw).catch((error) => {
      this._releaseColorVariant(raw);
      if (state.raw === raw) {
        state.raw = undefined;
      }
      throw error;
    });
    return raw.promise;
  }

  /**
   * @private Prepare only actual batch capacities before atomic publication/adoption.
   * @param state Live geometry/composition owner;none of its resource identity changes are deferred to a frame.
   * @param color Actual registered color token,or the initial raw presentation contract.
   * @returns Native readiness for each used normal/temporal capacity.
   * @throws Native errors or actual retirement across preparation awaits.
   */
  private async _prepareMaterialPipelines(
    state: State,
    color: PreparedImageryColor | undefined,
    forceBatches = false
  ): Promise<void> {
    const needsTemporal =
      color?.temporalOnly ||
      (this._temporalOwners.size !== 0 &&
        (color !== undefined || this._temporalOwners.size > this._pendingTemporalColors.size));
    // 先等瓦片预合成和当前目标的显示管线就绪。预合成无法显示时才编译直接绘制影像批次的管线。
    if (this._preferComposite && !forceBatches) {
      await this._ensureComposite(state, color);
      const display = this._compositeProgram?.displays.get(this._displayKey(color));
      if (
        state.composites.get(_compositeKey(color))?.command &&
        display &&
        (!needsTemporal || display.temporal)
      ) {
        return;
      }
    }
    const preparation = color === undefined ? undefined : this._colors.get(color);
    if (color !== undefined && preparation === undefined) {
      throw new DOMException('Imagery color preparation superseded.', 'AbortError');
    }
    const batches = preparation?.linear ? state.colors.get(color!)?.batches : state.batches;
    const family = preparation?.family ?? this._rawFamily;
    if (batches === undefined) {
      return;
    }
    for (const batch of batches) {
      if (!color?.temporalOnly && !family.pipelines.has(batch.layout.capacity)) {
        await this._pipelineFor(color, family, batch.layout);
        this._continued(state);
      }
      if (needsTemporal && !this._temporalPrograms.has(_temporalKey(color, batch.layout.capacity))) {
        await this._prepareTemporalProgram(color, batch.layout.capacity);
        this._continued(state);
      }
    }
  }

  /**
   * @private Share the one in-progress native pipeline for this admitted capacity.
   * @param color Owning color contract,or initial presentation.
   * @param family Existing bounded normal-pipeline owner.
   * @param layout Actual immutable material ABI.
   * @returns Existing preparation Promise;callers only enter after a ready-map miss.
   * @throws Only through the native preparation Promise.
   */
  private _pipelineFor(
    color: PreparedImageryColor | undefined,
    family: PipelineFamily,
    layout: ImageryBatchLayout
  ): Promise<PipelineHandle<GPURenderPipeline>> {
    let work = family.preparing.get(layout.capacity);
    if (work === undefined) {
      work = this._createBucketPipeline(color, family, layout);
      family.preparing.set(layout.capacity, work);
    }
    return work;
  }

  /**
   * @private Compile one real color/geometry family at the requested capacity;late results cannot resurrect a retired token.
   * @param color Immutable prepared color/profile/lighting token,or initial raw presentation.
   * @param family Token lifetime owning the new pipeline reference.
   * @param layout Same ABI as the buffer and static binding size.
   * @returns Owned ready pipeline,also registered in this family's finite ready map.
   * @throws Actual compiler/device/owner failure after releasing a partially acquired handle.
   */
  private async _createBucketPipeline(
    color: PreparedImageryColor | undefined,
    family: PipelineFamily,
    layout: ImageryBatchLayout
  ): Promise<PipelineHandle<GPURenderPipeline>> {
    let pipeline: PipelineHandle<GPURenderPipeline> | undefined;
    try {
      const format = color?.format ?? 'presentation';
      const physical = format === 'physical';
      const lighting = color?.lighting;
      const rawFloating = format === 'hdr' && color?.profile === undefined;
      const retained = rawFloating ? this._rawFloatingPipelines.get(layout.capacity) : undefined;
      if (retained !== undefined) {
        pipeline = retained.acquire();
      } else {
        let vertex = this._modules[0]!;
        let nativeLayout = this._layout!;
        let helper = '';
        let fragment = fragmentCode;
        let name = 'raw';
        if (physical) {
          const modules = await this._physicalModules.get(lighting!.variantKey)!;
          vertex = modules.vertex;
          helper = lighting!.shaderCode;
          fragment = physicalFragmentCode.replace('/*ATMOSPHERE_ARGUMENT*/', lighting!.shaderArguments);
          name = 'physical.' + lighting!.variantKey;
          nativeLayout = await this._backend.pipelineLayouts.getOrCreate([
            this._compiler!.layouts[0]!,
            lighting!.layout,
            this._materialLayout!,
            this._compiler!.layouts[3]!,
          ]);
        } else if (format === 'unreal') {
          fragment = unrealFragmentCode;
          name = 'unreal';
        } else if (color?.profile !== undefined) {
          fragment = hdrFragmentCode;
          name = 'cesium';
          nativeLayout = this._hdrLayout!;
        }
        const module =
          color === undefined && layout.capacity === 2
            ? this._modules[1]!
            : await this._materialModule(name, layout, helper + specializeImageryFragment(fragment, layout));
        pipeline = await this._preparePipeline(format, module, nativeLayout, vertex);
      }
      this._active();
      if (family.closed) {
        throw new DOMException('Imagery pipeline family retired during preparation.', 'AbortError');
      }
      // The same finite producer lease that protects rawFP16 capacity2 also
      // protects the other seven possible capacities across HDR plan changes.
      if (rawFloating && !this._rawFloatingPipelines.has(layout.capacity)) {
        this._rawFloatingPipelines.set(layout.capacity, pipeline.acquire());
      }
      family.pipelines.set(layout.capacity, pipeline);
      return pipeline;
    } catch (error) {
      if (pipeline !== undefined) {
        this._backend.pipelineCompiler.release(pipeline);
      }
      throw error;
    } finally {
      family.preparing.delete(layout.capacity);
    }
  }

  /**
   * @private Cache immutable fragment modules by finite feature/capacity identity at preparation only.
   * @param name Fixed raw/Cesium/UE/physical fragment family.
   * @param layout Actual bounded ABI.
   * @param code Already specialized internal source,including an optional lighting helper.
   * @returns Shared module preparation Promise;no frame-time strings or compiler work.
   * @throws Native compilation or actual program retirement through the returned Promise.
   */
  private _materialModule(
    name: string,
    layout: ImageryBatchLayout,
    code: string
  ): Promise<ShaderModuleHandle> {
    const key = name + '.' + layout.capacity;
    let work = this._materialModules.get(key);
    if (work === undefined) {
      work = this._createMaterialModule(key, code);
      this._materialModules.set(key, work);
    }
    return work;
  }

  /**
   * @private Retain one successful native module with the original program owner.
   * @param key Finite preparation-only family/capacity name.
   * @param code Actual final WGSL.
   * @returns Acquired module held until program retirement.
   * @throws Native/owner error;late modules are released before rejection.
   */
  private async _createMaterialModule(key: string, code: string): Promise<ShaderModuleHandle> {
    const source = await createShaderSource({
      id: 'imagerySurface.capacity.' + key,
      stage: 'fragment',
      entryPoints: ['main'],
      code,
    });
    const module = await this._backend.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(module);
      throw new Error('Imagery retired during capacity module preparation.');
    }
    this._modules.push(module);
    return module;
  }

  /**
   * @private Revoke a color/program lifetime before releasing each of its actual finite pipeline references.
   * @param family Existing pipeline owner;pending native tails observe the closed state.
   * @returns No value;ready references retire through the existing compiler.
   * @throws Never for owned handles.
   */
  private _releasePipelineFamily(family: PipelineFamily): void {
    family.closed = true;
    for (const pipeline of family.pipelines.values()) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    family.pipelines.clear();
    family.preparing.clear();
  }

  /**
   * @private Prepare a non-owning pipeline view of the tile's one actual temporal reader.
   * @param state Actual material/geometry identity owner.
   * @param pending The single native temporal binding/pose/material lease for this tile and history owner.
   * @param color Currently adopted immutable color contract.
   * @param layout Actual command's material capacity.
   * @returns Retained alias sharing the original binding and history state;never a new GPU allocation.
   * @throws Never after the caller's complete native preparation.
   */
  private _temporalRecord(
    state: State,
    pending: TemporalPreparation,
    color: PreparedImageryColor | undefined,
    layout: ImageryBatchLayout
  ): TemporalIndexedDraw {
    let record = pending.aliases.get(layout.capacity);
    if (record === undefined) {
      const pipeline = this._temporalPrograms.get(_temporalKey(color, layout.capacity))!.pipeline;
      record = layout.capacity === 2 ? pending.record! : { ...pending.record!, pipeline };
      record.pipeline = pipeline;
      pending.aliases.set(layout.capacity, record);
    }
    record.materialToken = record.compositionToken = state.temporalIdentity;
    return record;
  }
  /**
   * @private Preserve layer order,two-bank/256-entry splits and actual byte-budget admission for both independent pixel profiles.
   */
  private _stageBatches(owner: Pick<ColorVariant, 'batches'>, images: readonly ImagerySurfaceImage[]): void {
    let draft = this._pool.beginBatch();
    let sources: ImageryArraySource[] = [];
    let batchImages: ImagerySurfaceImage[] = [];
    for (const image of images) {
      if (sources.length === capacity || !this._pool.admit(image.source, draft)) {
        if (sources.length === 0) {
          throw new ImageryArrayCapacityError();
        }
        this._addBatch(owner, sources, batchImages, draft);
        draft = this._pool.beginBatch();
        sources = [];
        batchImages = [];
        if (!this._pool.admit(image.source, draft)) {
          throw new ImageryArrayCapacityError();
        }
      }
      sources.push(image.source);
      batchImages.push(image);
    }
    if (sources.length !== 0) {
      this._addBatch(owner, sources, batchImages, draft);
    }
  }
  /**
   * @private Commit/pin the ordered at-most-two-bank sequence and upload only its actual material prefixes.
   */
  private _addBatch(
    state: Pick<State, 'batches'>,
    sources: ImageryArraySource[],
    images: ImagerySurfaceImage[],
    draft: ReturnType<ImageryTextureArrayPool['beginBatch']>
  ): void {
    this._pool.commitBatch(sources, draft);
    this._pool.retainBatch(sources);
    let material: ImageryMaterialSlot | undefined;
    try {
      // Codex,2026-11-04:one CPU block and one upload per batch into a shared slab slot;unused capacity entries stay zero and are never read past the header count.
      const resolution = this._pool.resolveBatch(sources);
      const layout = getImageryBatchLayout(images.length);
      const data = new Float32Array(layout.byteLength / 4);
      const transforms = 0;
      const rectangles = layout.rectangleOffset / 4;
      const first = layout.parameterOffset / 4;
      const parameters = data.subarray(first, first + images.length * 4);
      const layerIds: number[] = [];
      for (let index = 0; index < images.length; index++) {
        const image = images[index]!;
        const offset = index * 4;
        data.set(image.mapping.translationAndScale, transforms + offset);
        data.set(image.mapping.textureCoordinateRectangle, rectangles + offset);
        parameters[offset] = image.alpha;
        parameters[offset + 1] = image.mapping.useWebMercatorT ? 1 : 0;
        parameters[offset + 2] = resolution.slots[index]!;
        parameters[offset + 3] = resolution.layers[index]!;
        layerIds.push(image.layerId);
      }
      data[layout.headerOffset / 4] = images.length;
      material = this._materials.acquire(layout.byteLength);
      this._backend.device.queue.writeBuffer(material.buffer, material.offset, data);
      state.batches.push({ sources, layerIds, resolution, layout, material, parameters, binding: undefined });
    } catch (error) {
      if (material !== undefined) {
        this._materials.release(material);
      }
      this._pool.releaseBatch(sources);
      throw error;
    }
  }
  /**
   * @private Async native preparation may cross actual release/device changes; commands publish atomically after all batches succeed.
   */
  private async _prepare(state: State): Promise<void> {
    try {
      if (state.inputs.length === 0) {
        return;
      }
      // All batches of one tile share a single prepared matrix writer/slot. Material changes never retain the CPU mesh or duplicate the MVP preparation.
      const surface = await this._compiler!.prepare({
        uniforms: { surface: { pages: this._pages!, slot: state.slot!, values: state.values } },
      });
      if (state.closed) {
        this._compiler!.release(surface);
        throw new Error('Imagery surface receipt was released during preparation.');
      }
      state.surface = surface;
      this._continued(state);
      // Codex,2026-10-31:an already prepared candidate may be adopted in the
      // next frame. New tiles must prepare its readers before publication too,
      // including candidates registered during a real temporal/native await.
      let selected: PreparedImageryColor | undefined;
      let revision: number;
      do {
        selected = this._color;
        revision = this._colorRevision;
        if (this._needsRaw()) {
          await this._prepareRaw(state);
          // Codex,2026-11-05:the composite never rejects (failure falls back to these batches),so both compile concurrently instead of serially.
          await Promise.all([
            this._needsRawComposite() ? this._ensureComposite(state, undefined) : undefined,
            selected === undefined ? this._prepareMaterialPipelines(state, undefined) : undefined,
          ]);
          this._continued(state);
        }
        for (const [color, preparation] of this._colors) {
          try {
            if (preparation.linear) {
              await this._deriveStateColor(state, color, preparation);
            }
            await Promise.all([
              this._ensureComposite(state, color),
              this._prepareMaterialPipelines(state, color),
            ]);
          } catch (error) {
            if (!preparation.closed && !preparation.signal?.aborted) {
              throw error;
            }
            this._continued(state);
          }
        }
        for (const owner of this._temporalOwners) {
          await this._prepareStateTemporal(state, owner);
        }
        this._continued(state);
      } while (selected !== this._color || revision !== this._colorRevision);
      this._selectColor(state, selected);
      state.published = true;
      this._publicationRevision++;
      if (!this._needsRawComposite()) {
        this._releaseComposite(state, rawCompositeKey);
      }
      if (!this._needsRaw() && state.raw !== undefined) {
        this._releaseColorVariant(state.raw);
        state.raw = undefined;
      }
    } catch (error) {
      this.release(state.receipt);
      throw error;
    }
  }
  /**
   * @private Source/device retirement is checked after real awaits, never by the stable frame's draw loop.
   */
  private _continued(state: State): void {
    this._active();
    if (state.closed) {
      throw new Error('Imagery surface receipt was released during preparation.');
    }
  }
  /**
   * @private Prepare static WGSL/layout/pipeline/page ABI once; the surface pass keeps its real color/depth attachment and ordering.
   */
  private async _initialize(): Promise<void> {
    const backend = this._backend;
    const vertex = await createShaderSource({
      id: 'imagerySurface.vertex',
      stage: 'vertex',
      entryPoints: ['main'],
      code: highLowCode + vertexCode,
    });
    const fragment = await createShaderSource({
      id: 'imagerySurface.fragment',
      stage: 'fragment',
      entryPoints: ['main'],
      code: specializeImageryFragment(fragmentCode, getImageryBatchLayout(2)),
    });
    this._modules.push(await backend.shaderCompiler.acquireModule({ source: vertex }));
    this._modules.push(await backend.shaderCompiler.acquireModule({ source: fragment }));
    // Codex,2026-11-02:one native layout supports all eight real block sizes.
    // The prepared batch and matching shader use the same immutable ABI;
    // native validation checks the actual binding against that shader's size.
    const surface = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 1,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 144 },
        },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const material = (this._materialLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 2, sampler: { type: 'filtering' } },
        { binding: 1, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 2, visibility: 2, sampler: { type: 'filtering' } },
        { binding: 3, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        {
          binding: 4,
          visibility: 2,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 0 },
        },
      ],
    }));
    const layout = await backend.pipelineLayouts.getOrCreate([surface, empty, material, empty]);
    this._layout = layout;
    if (!this._preferComposite) {
      this._pipeline = await this._preparePipeline('presentation', this._modules[1]!, layout);
      this._rawFamily.pipelines.set(2, this._pipeline);
    }
    // At most32KiB per page;the complete CPU mirror permits one upload across cached-tile holes without moving bindings.
    const packer = new UniformPacker({
      members: [
        { name: 'mvp', type: 'mat4x4<f32>' },
        { name: 'color', type: 'vec4<f32>' },
        { name: 'anchorHigh', type: 'vec4<f32>' },
        { name: 'anchorLow', type: 'vec4<f32>' },
        { name: 'cameraHigh', type: 'vec4<f32>' },
        { name: 'cameraLow', type: 'vec4<f32>' },
      ],
    });
    this._compiler = await DrawBindingCompiler.create(backend, {
      groups: [
        { layout: surface, bindings: [{ binding: 0, name: 'surface', packer }] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
      ],
    });
    this._pages = backend.createUniformPageSet({
      blockSize: 144,
      pageSlots: 128,
      label: 'imagery surface MVP',
      uploadMode: 'span',
    });
    backend.prepareIndexedDepth(this);
    this._active();
  }
  /**
   * @private Apply a complete source/capacity contract before collection.
   * Modification:Codex,2026-11-02;each prepared batch selects its actual finite shader ABI;temporal aliases share one native reader.
   */
  private _selectColor(state: State, color: PreparedImageryColor | undefined): void {
    const preparation = color === undefined ? undefined : this._colors.get(color);
    const batches = preparation?.linear ? state.colors.get(color!)!.batches : state.batches;
    const family = preparation?.family ?? this._rawFamily;
    const profile = color?.lighting ?? color?.profile;
    if (state.selectedColor !== color) {
      state.selectedColor = color;
      state.temporalIdentity = {};
      for (const pending of state.temporals.values()) {
        pending.aliases.clear();
      }
    }
    state.commands.length = 0;
    const composite = this._compositeCommand(state, color);
    if (composite !== undefined) {
      state.commands.push(composite);
    } else {
      for (let index = 0; index < batches.length; index++) {
        const batch = batches[index]!;
        const pipeline = color?.temporalOnly
          ? this._temporalPrograms.get(_temporalKey(color, batch.layout.capacity))!.pipeline
          : family.pipelines.get(batch.layout.capacity)!.pipeline!;
        let command = state.packets[index];
        if (command === undefined) {
          command = {
            pipeline,
            bindings: new SurfacePassBindings(
              state.surface!,
              profile,
              batch.binding!,
              batch.material.offsets
            ),
            positions: state.command.positions,
            ...(state.command.normals === undefined ? {} : { normals: state.command.normals }),
            coordinates: state.coordinates!,
            indices: state.command.indices,
            indexFormat: state.command.indexFormat,
            indexCount: state.command.indexCount,
          };
          state.packets.push(command);
        } else {
          command.pipeline = pipeline;
          const bindings = command.bindings as SurfacePassBindings;
          bindings.setMaterial(batch.binding!, batch.material.offsets);
          bindings.setProfile(profile);
        }
        command.temporal =
          this._temporal === undefined
            ? undefined
            : this._temporalRecord(state, state.temporals.get(this._temporal)!, color, batch.layout);
        state.commands.push(command);
      }
    }
    // GlobeSurface appends this complete current list contiguously after its terrain packet.
    // One native bundle retains all ordered imagery batches;the list itself remains producer-owned and is never snapshotted per frame.
    if (state.commands.length !== 0) {
      state.commands[0]!.bundleRange = state.commands;
    }
    // A smaller color variant can leave reusable packet slots beyond its
    // current range;they must not retain a released history-owner alias.
    for (let index = composite === undefined ? batches.length : 0; index < state.packets.length; index++) {
      state.packets[index]!.temporal = undefined;
    }
    for (const pending of state.temporals.values()) {
      if (pending.record !== undefined) {
        // A pending history can target a different attachment than the surface still on screen.
        const program = this._temporalPrograms.get(_temporalKey(color));
        if (program) pending.record.pipeline = program.pipeline;
      }
    }
    this._updateTemporalIdentity(state);
  }
  /**
   * @private Only actual content/profile changes replace the bare identity;all real batches of this publication share one pose/validity reader.
   */
  private _updateTemporalIdentity(state: State): void {
    for (const pending of state.temporals.values()) {
      if (pending.record !== undefined) {
        pending.record.materialToken = state.temporalIdentity;
        pending.record.compositionToken = state.temporalIdentity;
        for (const record of pending.aliases.values()) {
          record.materialToken = state.temporalIdentity;
          record.compositionToken = state.temporalIdentity;
        }
      }
    }
  }
  /**
   * @private The original load and temporal-enable paths share one native reader per complete tile composition.
   */
  private _prepareStateTemporal(state: State, owner: TemporalGeometry): Promise<void> {
    let pending = state.temporals.get(owner);
    if (pending === undefined) {
      pending = { promise: undefined as unknown as Promise<void>, record: undefined, aliases: new Map() };
      state.temporals.set(owner, pending);
      pending.promise = this._createStateTemporal(state, owner, pending);
    }
    return pending.promise;
  }
  /**
   * @private Native preparation can finish after source/tile/extent cancellation;only this still-owned reader may publish.
   */
  private async _createStateTemporal(
    state: State,
    owner: TemporalGeometry,
    pending: TemporalPreparation
  ): Promise<void> {
    let record: TemporalIndexedDraw | undefined;
    try {
      const color = this._pendingTemporalColors.get(owner) ?? this._color;
      const display =
        state.composites.get(_compositeKey(color))?.command &&
        this._compositeProgram?.displays.get(this._displayKey(color));
      const program = display?.temporal ?? (await this._prepareTemporalProgram(color));
      if (state.closed || !this._temporalOwners.has(owner)) {
        return;
      }
      const source = state.temporalInput;
      if (source === undefined) {
        throw new Error('Temporal imagery requires the actual terrain world and continuity owner.');
      }
      record = await owner.prepareDraw({
        pipeline: program.pipeline,
        world: source.world,
        policy: staticTemporalMaterialPolicy,
        tile: source.tile,
        geometryToken: source.geometryToken,
        materialToken: state.temporalIdentity,
        compositionToken: state.temporalIdentity,
      });
    } catch (error) {
      if (state.closed || !this._temporalOwners.has(owner) || state.temporals.get(owner) !== pending) {
        return;
      }
      throw error;
    }
    if (state.closed || !this._temporalOwners.has(owner) || state.temporals.get(owner) !== pending) {
      owner.releaseDraw(record);
      return;
    }
    // On adoption _selectColor assigns the composite or batch program to each actual reader.
    record.materialToken = record.compositionToken = state.temporalIdentity;
    pending.record = record;
    if (this._temporal === owner && state.published) {
      this._selectColor(state, state.selectedColor);
    }
  }
  /**
   * @private Prepare finite real color/lighting shader families with shared ABI;no per-frame cache keys or source rewriting.
   */
  private _prepareTemporalProgram(
    color: PreparedImageryColor | undefined,
    capacity = 2
  ): Promise<TemporalSurfacePipeline> {
    const key = _temporalKey(color, capacity);
    let work = this._temporalPreparing.get(key);
    if (work === undefined) {
      work = this._createTemporalProgram(key, color, getImageryBatchLayout(capacity));
      this._temporalPreparing.set(key, work);
    }
    return work;
  }
  /**
   * @private Preserve original premultiplied source-over only on color;motion and true-depth independently replace their attachments.
   */
  private async _createTemporalProgram(
    key: string,
    color: PreparedImageryColor | undefined,
    layout: ImageryBatchLayout
  ): Promise<TemporalSurfacePipeline> {
    const physical = color?.format === 'physical';
    const lighting = color?.lighting;
    const helper = physical ? lighting!.shaderCode : '';
    const fragment = physical
      ? physicalFragmentCode.replace('/*ATMOSPHERE_ARGUMENT*/', lighting!.shaderArguments)
      : color?.format === 'unreal'
        ? unrealFragmentCode
        : color?.profile !== undefined
          ? hdrFragmentCode
          : fragmentCode;
    const groups = this._compiler!.layouts;
    const pipeline = await TemporalSurfacePipeline.create(this._backend, {
      id: 'imagerySurface.' + key,
      vertexCode: helper + highLowCode + (physical ? this._physicalVertexCode : vertexCode),
      fragmentCode: helper + specializeImageryFragment(fragment, layout),
      output: physical ? 'out' : 'output',
      position: 'relativePosition',
      groups: [
        groups[0]!,
        physical ? lighting!.layout : color?.profile !== undefined ? this._hdrGroup! : groups[1]!,
        this._materialLayout!,
        groups[3]!,
      ],
      drawLayout: this._temporalLayout!,
      buffers: physical ? this._physicalBuffers : surfaceBuffers,
      color: {
        format: color === undefined || color.format === 'presentation' ? this._backend.format : 'rgba16float',
        blend: {
          color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        },
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depth: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
    });
    if (this._destroyed) {
      pipeline.destroy();
      throw new Error('Imagery retired during temporal pipeline preparation.');
    }
    this._temporalPrograms.set(key, pipeline);
    return pipeline;
  }
  /**
   * @private Share one preparation per actual tile/color pair; native geometry and its retained MVP page are borrowed,not duplicated.
   */
  private _deriveStateColor(
    state: State,
    color: PreparedImageryColor,
    preparation: ColorPreparation
  ): Promise<void> {
    let variant = state.colors.get(color);
    if (variant === undefined) {
      variant = { batches: [], leases: [], promise: undefined, closed: false };
      state.colors.set(color, variant);
      const owned = variant;
      owned.promise = this._prepareColorVariant(state, color, preparation, owned).catch((error) => {
        this._releaseColorVariant(owned);
        if (state.colors.get(color) === owned) {
          state.colors.delete(color);
        }
        throw error;
      });
    }
    return variant.promise!;
  }
  /**
   * @private Only actual asynchronous ownership can expire; no texture/parameter Schema inspection enters frame execution.
   */
  private _checkColor(state: State, preparation: ColorPreparation | undefined, variant: ColorVariant): void {
    if (
      this._destroyed ||
      state.closed ||
      preparation?.closed ||
      variant.closed ||
      preparation?.signal?.aborted
    ) {
      throw new DOMException('Imagery color preparation superseded.', 'AbortError');
    }
  }
  /**
   * @private Prepare linear source pixels and corresponding two-bank materials while the old complete draw remains published.
   */
  private async _prepareColorVariant(
    state: State,
    color: PreparedImageryColor,
    preparation: ColorPreparation,
    variant: ColorVariant
  ): Promise<void> {
    const images: ImagerySurfaceImage[] = [];
    for (let index = 0; index < state.inputs.length; index++) {
      const input = state.inputs[index]!;
      const lease = await this._colorSources!.prepareLinear(input.source, preparation.signal);
      try {
        this._checkColor(state, preparation, variant);
      } catch (error) {
        lease.release();
        throw error;
      }
      variant.leases.push(lease);
      images.push({ ...input, source: lease.source, alpha: state.alphas[index]! });
    }
    this._stageBatches(variant, images);
    await this._prepareBatches(state, variant, preparation);
  }
  /**
   * @private Raw arrays copy every source mip, so deferred raw chains are generated together before the first residency copy.
   */
  private async _prepareRawBatches(state: State, raw: ColorVariant): Promise<void> {
    let pending: Promise<void>[] | undefined;
    if (this._colorSources !== undefined) {
      for (const batch of raw.batches) {
        const work = this._colorSources.prepareRaw(batch.sources);
        if (work !== undefined) {
          (pending ??= []).push(work);
        }
      }
    }
    if (pending !== undefined) {
      await Promise.all(pending);
    }
    await this._prepareBatches(state, raw);
  }
  /**
   * @private Raw and linear materials share native ownership/late cleanup only,never their pixels or mip chains.
   */
  private async _prepareBatches(
    state: State,
    variant: ColorVariant,
    preparation?: ColorPreparation
  ): Promise<void> {
    for (const batch of variant.batches) {
      await this._pool.ensureResident(batch.sources);
      this._checkColor(state, preparation, variant);
      const first = batch.resolution.banks[0]!;
      const second = batch.resolution.banks[1] ?? first;
      const resources = this._backend.resources;
      const binding = await this._backend.bindGroups.getOrCreate({
        layout: this._materialLayout!,
        bindings: [
          { binding: 0, resource: resources.get(first.sampler) },
          { binding: 1, resource: resources.get(first.view) },
          { binding: 2, resource: resources.get(second.sampler) },
          { binding: 3, resource: resources.get(second.view) },
          {
            binding: 4,
            resource: resources.get(batch.material.buffer),
            staticOffset: 0,
            staticSize: batch.layout.byteLength,
          },
        ],
      });
      try {
        this._checkColor(state, preparation, variant);
      } catch (error) {
        this._backend.bindGroups.release(binding);
        throw error;
      }
      batch.binding = binding;
    }
    // Opacity may change while a real source/native binding waits. Refresh the
    // retained material prefix before this candidate becomes drawable.
    for (let index = 0; index < state.inputs.length; index++) {
      this._setBatchAlpha(variant.batches, state.inputs[index]!.layerId, state.alphas[index]!);
    }
  }
  /**
   * @private Retire material readers/residency before the derived source leases; borrowed geometry/MVP remain with their tile publication.
   */
  private _releaseColorVariant(variant: ColorVariant): void {
    if (variant.closed) {
      return;
    }
    variant.closed = true;
    for (const batch of variant.batches) {
      if (batch.binding !== undefined) {
        this._backend.bindGroups.release(batch.binding);
      }
      this._materials.release(batch.material);
      this._pool.releaseBatch(batch.sources);
    }
    variant.batches.length = 0;
    for (const lease of variant.leases) {
      lease.release();
    }
    variant.leases.length = 0;
  }
  /**
   * @private Apply only changed alpha words at the real layer-configuration boundary,including still-preparing color records.
   */
  private _setBatchAlpha(batches: readonly Batch[], layerId: number, value: number): void {
    for (const batch of batches) {
      for (let index = 0; index < batch.layerIds.length; index++) {
        if (batch.layerIds[index] === layerId && batch.parameters[index * 4] !== value) {
          batch.parameters[index * 4] = value;
          this._backend.device.queue.writeBuffer(
            batch.material.buffer,
            batch.material.offset + batch.layout.parameterOffset + index * 16,
            batch.parameters.buffer,
            batch.parameters.byteOffset + index * 16,
            4
          );
        }
      }
    }
  }
  /**
   * @private Select this color family's tile composite once it and its display (its TAA variant while reconstruction is on) are ready.
   * Otherwise the original ordered batches stay selected;they remain retained for fallback and re-composition.
   */
  private _compositeCommand(state: State, color: PreparedImageryColor | undefined): IndexedDraw | undefined {
    const command = state.composites.get(_compositeKey(color))?.command;
    if (command === undefined) {
      return undefined;
    }
    const display = this._compositeProgram!.displays.get(this._displayKey(color));
    if (display === undefined) {
      return undefined;
    }
    let temporal: TemporalIndexedDraw | undefined;
    if (this._temporal !== undefined) {
      const pending = state.temporals.get(this._temporal);
      if (display.temporal === undefined || pending?.record === undefined) {
        return undefined;
      }
      // Alias 0 never collides with a batch capacity (2..256);it shares the tile's one temporal binding/pose/material reader.
      temporal = pending.aliases.get(0);
      if (temporal === undefined) {
        temporal = { ...pending.record };
        pending.aliases.set(0, temporal);
      }
      temporal.pipeline = display.temporal.pipeline;
      temporal.materialToken = temporal.compositionToken = state.temporalIdentity;
    }
    command.pipeline = display.pipeline?.pipeline ?? display.temporal!.pipeline;
    command.temporal = temporal;
    return command;
  }
  /**
   * @private Display family:the presentation attachment,the FP16 attachment,or FP16 with this lighting's helper/layout.
   */
  private _displayKey(color: PreparedImageryColor | undefined): string {
    if (color === undefined || color.format === 'presentation') {
      return this._backend.format;
    }
    return color.lighting === undefined
      ? 'rgba16float'
      : 'physical.' + color.lighting.variantKey + (color.temporalOnly ? '.taa' : '');
  }
  /**
   * @private Raw composites exist only for an actual current/pending raw-keyed contract,like the raw batches for raw/gamma readers.
   */
  private _needsRawComposite(): boolean {
    if (this._color === undefined) {
      return true;
    }
    for (const color of this._colors.keys()) {
      if (_compositeKey(color) === rawCompositeKey) {
        return true;
      }
    }
    return false;
  }
  /**
   * @private The batch owner a composite rasterizes:raw/gamma read the raw variant,linear the color's derived variant;undefined once retired.
   */
  private _compositeOwner(state: State, key: object): ColorVariant | undefined {
    if (key === rawCompositeKey) {
      return state.raw;
    }
    const color = key as PreparedImageryColor;
    if (!this._colors.has(color)) {
      return undefined;
    }
    return color.profile !== undefined ? state.raw : state.colors.get(color);
  }
  /**
   * @private One composite preparation per tile publication and family;failures fall back to the retained batches and are counted,not rethrown.
   */
  private _ensureComposite(state: State, color: PreparedImageryColor | undefined): Promise<void> {
    const key = _compositeKey(color);
    let work = state.compositing.get(key);
    if (work === undefined) {
      work = this._createComposite(state, key, color);
      state.compositing.set(key, work);
    } else if (key === rawCompositeKey) {
      // Presentation and raw HDR share baked pixels, but use different display attachments.
      // A mode switch can arrive while the first tile bake is still in flight.
      return work.then(async () => {
        if (state.composites.has(key)) {
          try {
            await this._prepareCompositeDisplay(this._compositeProgram!, color);
          } catch (error) {
            this.compositeStatistics.failures++;
            this.compositeStatistics.lastFailure = String(error);
          }
        }
      });
    }
    return work;
  }
  /**
   * @private Create the tile composite after its batches are resident and bound,then wait only for its submission (never GPU completion).
   */
  private async _createComposite(
    state: State,
    key: object,
    color: PreparedImageryColor | undefined
  ): Promise<void> {
    const requestedAt = performance.now();
    const kind: CompositeKind =
      key === rawCompositeKey ? 'raw' : color!.profile !== undefined ? 'gamma' : 'linear';
    const owner = this._compositeOwner(state, key);
    let composite: Composite | undefined;
    try {
      if (owner === undefined) {
        throw new DOMException('Imagery composite source retired.', 'AbortError');
      }
      const batches = owner.batches;
      const program = await this._prepareCompositeProgram();
      this._compositeLive(state, key, owner);
      const [, display] = await Promise.all([
        this._prepareCompositePipelines(program, kind, batches),
        this._prepareCompositeDisplay(program, color),
      ]);
      this._compositeLive(state, key, owner);
      const target = await this._compositeTargets.acquire(
        _compositeSize(state.inputs),
        kind === 'raw' ? 'rgba8unorm' : 'rgba16float',
        program.layout,
        program.sampler
      );
      try {
        this._compositeLive(state, key, owner);
      } catch (error) {
        this._compositeTargets.release(target);
        throw error;
      }
      const pipelines = batches.map((batch) => program.pipelines.get(kind + '.' + batch.layout.capacity)!);
      composite = {
        state,
        key,
        kind,
        batches,
        pipelines,
        profile: kind === 'gamma' ? color!.profile : undefined,
        target,
        command: undefined,
        dirty: false,
        pending: undefined,
        error: undefined,
        requestedAt,
        queuedAt: requestedAt,
        version: 0,
        closed: false,
      };
      state.composites.set(key, composite);
      this.compositeStatistics.tiles++;
      this.compositeStatistics.bytes += target.bytes;
      await this._requestComposite(composite, requestedAt);
      this._compositeLive(state, key, owner);
      composite.command = {
        pipeline: display.pipeline?.pipeline ?? display.temporal!.pipeline,
        bindings: new SurfacePassBindings(state.surface!, color?.lighting, target.binding),
        positions: state.command.positions,
        ...(state.command.normals === undefined ? {} : { normals: state.command.normals }),
        coordinates: state.coordinates!,
        indices: state.command.indices,
        indexFormat: state.command.indexFormat,
        indexCount: state.command.indexCount,
      };
    } catch (error) {
      // Retirement of the tile/batch owner/color/program is not a composite failure;its release already returned the target.
      if (
        owner === undefined ||
        state.closed ||
        this._destroyed ||
        this._compositeOwner(state, key) !== owner ||
        composite?.closed === true
      ) {
        return;
      }
      this.compositeStatistics.failures++;
      this.compositeStatistics.lastFailure = String(error);
      this._releaseComposite(state, key);
    }
  }
  /**
   * @private Tile,batch-owner,color and owner lifetimes are the only states that can change across real awaits here.
   */
  private _compositeLive(state: State, key: object, owner: ColorVariant): void {
    this._continued(state);
    if (this._compositeOwner(state, key) !== owner) {
      throw new DOMException('Imagery composite source retired during preparation.', 'AbortError');
    }
  }
  /**
   * @private Alpha/gamma changed after composition:re-render into the same texture;failure drops back to the original batches for this tile.
   */
  private _recomposite(composite: Composite): void {
    this._requestComposite(composite, performance.now()).catch(async (error) => {
      const state = composite.state;
      if (composite.closed || state.composites.get(composite.key) !== composite) {
        return;
      }
      this.compositeStatistics.failures++;
      this.compositeStatistics.lastFailure = String(error);
      // Retain the last valid texture until the exceptional batch reader is available.
      if (this._preferComposite) {
        const colors =
          composite.key === rawCompositeKey
            ? [
                undefined,
                ...Array.from(this._colors.keys()).filter(
                  (color) => _compositeKey(color) === rawCompositeKey
                ),
              ]
            : [composite.key as PreparedImageryColor];
        try {
          for (const color of colors) {
            if (color === undefined || this._colors.has(color)) {
              await this._prepareMaterialPipelines(state, color, true);
            }
          }
        } catch (fallbackError) {
          if (!composite.closed) this.compositeStatistics.lastFailure = String(fallbackError);
          return;
        }
        if (composite.closed || state.composites.get(composite.key) !== composite) return;
      }
      this._releaseComposite(state, composite.key);
      if (state.published) {
        this._selectColor(state, state.selectedColor);
      }
    });
  }
  /**
   * @private Coalesce requests;a request arriving while one submission is pending re-runs once after it,with the material words then current.
   */
  private _requestComposite(composite: Composite, requestedAt: number): Promise<void> {
    composite.dirty = true;
    if (composite.pending === undefined) {
      composite.requestedAt = requestedAt;
      composite.pending = this._runComposite(composite);
    }
    return composite.pending;
  }
  /**
   * @private The target's reusable mip passes are encoded after each raster;dirty is cleared at encode time.
   */
  private async _runComposite(composite: Composite): Promise<void> {
    try {
      while (composite.dirty && !composite.closed) {
        composite.queuedAt = performance.now();
        this._compositeQueue.push(composite);
        this._compositeFlush ??= this._runCompositeFlush();
        await this._compositeFlush;
        const error = composite.error;
        if (error !== undefined) {
          composite.error = undefined;
          throw error;
        }
      }
    } finally {
      composite.pending = undefined;
    }
  }
  /**
   * @private Same boundary as the array pool:defer to the end of the active Scene frame,then one encoder and one submit for all queued tiles. Never waits for GPU idle.
   */
  private async _runCompositeFlush(): Promise<void> {
    await Promise.resolve();
    for (
      let waits = 0;
      this._backend.frameActive &&
      !this._destroyed &&
      !this._backend.destroyed &&
      this._backend.deviceGeneration === this._generation;
      waits++
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, waits < 64 ? 0 : 8));
    }
    const queue = this._compositeQueue;
    this._compositeQueue = [];
    this._compositeFlush = undefined;
    const accepted: Composite[] = [];
    for (const composite of queue) {
      if (composite.closed) {
        continue;
      }
      if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
        composite.error = new Error('Imagery owner/device retired before tile composition.');
        continue;
      }
      accepted.push(composite);
    }
    if (accepted.length === 0) {
      return;
    }
    try {
      const program = this._compositeProgram!;
      const encoder = this._backend.createTextureWorkEncoder();
      for (const composite of accepted) {
        composite.dirty = false;
        this._encodeComposite(encoder, program, composite);
      }
      this._backend.submitTextureWork(encoder);
      const now = performance.now();
      const statistics = this.compositeStatistics;
      statistics.submissions++;
      for (const composite of accepted) {
        statistics.composited++;
        const request = now - composite.requestedAt;
        const queued = now - composite.queuedAt;
        statistics.requestToSubmitTotal += request;
        statistics.queueToSubmitTotal += queued;
        if (request > statistics.requestToSubmitMax) {
          statistics.requestToSubmitMax = request;
        }
        if (queued > statistics.queueToSubmitMax) {
          statistics.queueToSubmitMax = queued;
        }
      }
    } catch (error) {
      for (const composite of accepted) {
        composite.error = error;
      }
    }
  }
  /**
   * @private Original batches,shader family,order and premultiplied source-over into a cleared tile-UV target,then the composite's own mips.
   * Gamma composites bind the shared Cesium gamma profile as group 1,exactly as the on-screen HDR batch shader reads it.
   */
  private _encodeComposite(
    encoder: GPUCommandEncoder,
    program: CompositeProgram,
    composite: Composite
  ): void {
    const state = composite.state;
    const target = composite.target;
    const pass = encoder.beginRenderPass(target.descriptor);
    pass.setBindGroup(0, program.empty);
    pass.setBindGroup(
      1,
      composite.profile === undefined ? program.empty : composite.profile.command.record.bindGroup!
    );
    pass.setBindGroup(3, program.empty);
    pass.setVertexBuffer(0, state.coordinates!);
    pass.setIndexBuffer(state.command.indices, state.command.indexFormat);
    const batches = composite.batches;
    for (let index = 0; index < batches.length; index++) {
      const batch = batches[index]!;
      pass.setPipeline(composite.pipelines[index]!.pipeline!);
      pass.setBindGroup(2, batch.binding!.bindGroup!, batch.material.offsets);
      pass.drawIndexed(state.command.indexCount);
    }
    pass.end();
    this._mipmaps.encode(target.mips, encoder);
    composite.version = ++this._compositeRevision;
  }
  /**
   * @private Retire one family's composite;pending work observes closed. The original batches stay owned by their variant.
   */
  private _releaseComposite(state: State, key: object): void {
    const composite = state.composites.get(key);
    state.composites.delete(key);
    state.compositing.delete(key);
    if (composite === undefined) {
      return;
    }
    composite.closed = true;
    composite.command = undefined;
    const target = composite.target;
    this.compositeStatistics.tiles--;
    this.compositeStatistics.bytes -= target.bytes;
    this._compositeTargets.release(target);
  }
  /**
   * @private Retire every family's composite of this tile,including preparations still in flight.
   */
  private _releaseComposites(state: State): void {
    for (const key of Array.from(state.compositing.keys())) {
      this._releaseComposite(state, key);
    }
    for (const key of Array.from(state.composites.keys())) {
      this._releaseComposite(state, key);
    }
  }
  /**
   * @private One shared setup:composite raster vertex,display fragment,layouts,sampler and both plain display targets (presentation and FP16).
   */
  private _prepareCompositeProgram(): Promise<CompositeProgram> {
    this._compositeSetup ??= this._createCompositeProgram();
    return this._compositeSetup;
  }
  private async _createCompositeProgram(): Promise<CompositeProgram> {
    const backend = this._backend;
    const empty = this._compiler!.layouts[1]!;
    const layout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 2, sampler: { type: 'filtering' } },
        { binding: 1, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d' } },
      ],
    });
    const compositeLayout = await backend.pipelineLayouts.getOrCreate([
      empty,
      empty,
      this._materialLayout!,
      empty,
    ]);
    const displayLayout = await backend.pipelineLayouts.getOrCreate([
      this._compiler!.layouts[0]!,
      empty,
      layout,
      empty,
    ]);
    const vertex = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'imagerySurface.composite.vertex',
        stage: 'vertex',
        entryPoints: ['main'],
        code: compositeVertexCode,
      }),
    });
    this._modules.push(vertex);
    const display = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'imagerySurface.composite.fragment',
        stage: 'fragment',
        entryPoints: ['main'],
        code: compositeDisplayCode,
      }),
    });
    this._modules.push(display);
    this._active();
    const emptyGroup = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._active();
    const program: CompositeProgram = {
      empty: emptyGroup,
      layout,
      compositeLayout,
      displayLayout,
      vertex,
      display,
      sampler: backend.createSamplerResource({
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        addressModeW: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
      }),
      displays: new Map(),
      displaysPreparing: new Map(),
      pipelines: new Map(),
      preparing: new Map(),
    };
    this._compositeProgram = program;
    // The first tile requests the display for its actual attachment in _createComposite.
    return program;
  }
  /**
   * @private Share one preparation per display family;physical families are created on first use by a lit color.
   */
  private _prepareCompositeDisplay(
    program: CompositeProgram,
    color: PreparedImageryColor | undefined
  ): Promise<CompositeDisplay> {
    const key = this._displayKey(color);
    let work = program.displaysPreparing.get(key);
    if (work) return work;
    const ready = program.displays.get(key);
    if (ready !== undefined) {
      return Promise.resolve(ready);
    }
    work = this._createCompositeDisplay(program, key, color).finally(() =>
      program.displaysPreparing.delete(key)
    );
    program.displaysPreparing.set(key, work);
    return work;
  }
  /**
   * @private Plain displays sample the composite in the ordinary surface vertex ABI;physical displays use the lighting vertex/group 1 and light the composited reflectance.
   */
  private async _createCompositeDisplay(
    program: CompositeProgram,
    key: string,
    color: PreparedImageryColor | undefined
  ): Promise<CompositeDisplay> {
    const lighting = color?.lighting;
    let pipeline: PipelineHandle<GPURenderPipeline> | undefined;
    if (lighting === undefined) {
      pipeline = await this._preparePipeline(
        key === this._backend.format ? 'presentation' : 'hdr',
        program.display,
        program.displayLayout
      );
    } else if (!color!.temporalOnly) {
      const atmosphere = lighting.variantKey;
      const vertex = (await this._physicalModules.get(atmosphere)!).vertex;
      this._active();
      const fragment = await this._backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'imagerySurface.composite.physical.' + atmosphere,
          stage: 'fragment',
          entryPoints: ['main'],
          code:
            lighting.shaderCode +
            compositePhysicalCode.replace('/*ATMOSPHERE_ARGUMENT*/', lighting.shaderArguments),
        }),
      });
      if (this._destroyed) {
        this._backend.shaderCompiler.release(fragment);
        throw new Error('Imagery retired during composite display preparation.');
      }
      this._modules.push(fragment);
      const layout = await this._backend.pipelineLayouts.getOrCreate([
        this._compiler!.layouts[0]!,
        lighting.layout,
        program.layout,
        this._compiler!.layouts[3]!,
      ]);
      pipeline = await this._preparePipeline('physical', fragment, layout, vertex);
    }
    if (this._destroyed || this._compositeProgram !== program) {
      if (pipeline) this._backend.pipelineCompiler.release(pipeline);
      throw new Error('Imagery retired during composite display preparation.');
    }
    const display: CompositeDisplay = {
      key,
      format: key === this._backend.format ? this._backend.format : 'rgba16float',
      lightingLayout: lighting?.layout,
      shaderCode: lighting?.shaderCode,
      shaderArguments: lighting?.shaderArguments ?? '',
      pipeline,
      temporal: undefined,
      temporalWork: undefined,
    };
    program.displays.set(key, display);
    if (color?.temporalOnly) {
      try {
        await this._prepareDisplayTemporal(display);
        return display;
      } catch (error) {
        program.displays.delete(key);
        throw error;
      }
    }
    // A display created while reconstruction is prepared gets its TAA variant in the background;until then the batches stay selected.
    if (this._temporalOwners.size !== 0) {
      this._prepareDisplayTemporal(display).catch((error) => {
        this.compositeStatistics.failures++;
        this.compositeStatistics.lastFailure = String(error);
      });
    }
    return display;
  }
  /**
   * @private One TAA variant per display family,prepared only while reconstruction is (being) enabled.
   */
  private _prepareDisplayTemporal(display: CompositeDisplay): Promise<void> {
    display.temporalWork ??= this._createDisplayTemporal(display).catch((error) => {
      display.temporalWork = undefined;
      throw error;
    });
    return display.temporalWork;
  }
  /**
   * @private Same composite display body with the motion and true-depth outputs added,exactly like the batch temporal variants.
   */
  private async _createDisplayTemporal(display: CompositeDisplay): Promise<void> {
    const physical = display.shaderCode !== undefined;
    const helper = display.shaderCode ?? '';
    const groups = this._compiler!.layouts;
    const fragment = physical
      ? compositePhysicalCode.replace('/*ATMOSPHERE_ARGUMENT*/', display.shaderArguments)
      : compositeDisplayCode;
    const pipeline = await TemporalSurfacePipeline.create(this._backend, {
      id: 'imagerySurface.composite.' + display.key.replace(/\.taa$/, ''),
      vertexCode: helper + highLowCode + (physical ? this._physicalVertexCode : vertexCode),
      fragmentCode: helper + fragment,
      output: physical ? 'out' : 'output',
      position: 'relativePosition',
      groups: [groups[0]!, display.lightingLayout ?? groups[1]!, this._compositeProgram!.layout, groups[3]!],
      drawLayout: this._temporalLayout!,
      buffers: physical ? this._physicalBuffers : surfaceBuffers,
      color: { format: display.format, blend: premultipliedOver },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depth: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
    });
    if (this._destroyed || this._compositeProgram?.displays.get(display.key) !== display) {
      pipeline.destroy();
      throw new Error('Imagery retired during composite temporal preparation.');
    }
    display.temporal = pipeline;
    if (this._temporal !== undefined) {
      for (const state of this._states.values()) {
        if (state.published) {
          this._selectColor(state, state.selectedColor);
        }
      }
    }
  }
  /**
   * @private One composite raster pipeline per family and actual batch capacity,reusing that family's screen fragment modules.
   */
  private async _prepareCompositePipelines(
    program: CompositeProgram,
    kind: CompositeKind,
    batches: readonly Batch[]
  ): Promise<void> {
    const works: Promise<void>[] = [];
    for (const batch of batches) {
      const key = kind + '.' + batch.layout.capacity;
      if (program.pipelines.has(key)) {
        continue;
      }
      let work = program.preparing.get(key);
      if (work === undefined) {
        work = this._createCompositePipeline(program, kind, batch.layout).finally(() =>
          program.preparing.delete(key)
        );
        program.preparing.set(key, work);
      }
      works.push(work);
    }
    await Promise.all(works);
  }
  private async _createCompositePipeline(
    program: CompositeProgram,
    kind: CompositeKind,
    layout: ImageryBatchLayout
  ): Promise<void> {
    const two = layout.capacity === 2;
    let module: ShaderModuleHandle;
    let pipelineLayout = program.compositeLayout;
    if (kind === 'raw') {
      module = two
        ? this._modules[1]!
        : await this._materialModule('raw', layout, specializeImageryFragment(fragmentCode, layout));
    } else if (kind === 'gamma') {
      module = two
        ? await this._hdrModule!
        : await this._materialModule('cesium', layout, specializeImageryFragment(hdrFragmentCode, layout));
      const empty = this._compiler!.layouts[1]!;
      pipelineLayout = await this._backend.pipelineLayouts.getOrCreate([
        empty,
        this._hdrGroup!,
        this._materialLayout!,
        empty,
      ]);
    } else {
      module = two
        ? await (this._unrealModule ??= this._prepareUnrealModule())
        : await this._materialModule('unreal', layout, specializeImageryFragment(unrealFragmentCode, layout));
    }
    this._active();
    const pipeline = await this._backend.pipelineCompiler.acquireRender({
      layout: pipelineLayout,
      vertex: {
        module: program.vertex,
        entryPoint: 'main',
        buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] }],
      },
      fragment: {
        module,
        entryPoint: 'main',
        targets: [{ format: kind === 'raw' ? 'rgba8unorm' : 'rgba16float', blend: premultipliedOver }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(pipeline);
      throw new Error('Imagery retired during composite pipeline preparation.');
    }
    program.pipelines.set(kind + '.' + layout.capacity, pipeline);
  }
  /**
   * @private Retire shared composite programs after all tiles released their composites.
   */
  private _releaseCompositeProgram(): void {
    const program = this._compositeProgram;
    this._compositeProgram = undefined;
    if (program === undefined) {
      return;
    }
    for (const display of program.displays.values()) {
      if (display.pipeline) this._backend.pipelineCompiler.release(display.pipeline);
      display.temporal?.destroy();
    }
    for (const pipeline of program.pipelines.values()) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    program.displays.clear();
    program.pipelines.clear();
    if (!this._backend.destroyed) {
      this._backend.releaseSamplerResource(program.sampler);
    }
  }
  /**
   * @private Compile only when native HDR is actually requested; late modules are retired after owner destruction.
   */
  private async _prepareHdrModule(): Promise<ShaderModuleHandle> {
    const backend = this._backend;
    const source = await createShaderSource({
      id: 'imagerySurface.cesiumHdr.fragment',
      stage: 'fragment',
      entryPoints: ['main'],
      code: specializeImageryFragment(hdrFragmentCode, getImageryBatchLayout(2)),
    });
    const module = await backend.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      backend.shaderCompiler.release(module);
      throw new Error('Imagery surface was destroyed during HDR preparation.');
    }
    this._modules.push(module);
    this._hdrGroup = await backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 2, buffer: { type: 'uniform', minBindingSize: 16 } }],
    });
    this._hdrLayout = await backend.pipelineLayouts.getOrCreate([
      this._compiler!.layouts[0]!,
      this._hdrGroup,
      this._materialLayout!,
      this._compiler!.layouts[3]!,
    ]);
    return module;
  }
  /**
   * @private Prepare the UE fragment for samples from actual sRGB linear-filtered source variants; sampling already applies EOTF.
   */
  private async _prepareUnrealModule(): Promise<ShaderModuleHandle> {
    const source = await createShaderSource({
      id: 'imagerySurface.unreal.fragment',
      stage: 'fragment',
      entryPoints: ['main'],
      code: specializeImageryFragment(unrealFragmentCode, getImageryBatchLayout(2)),
    });
    const module = await this._backend.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(module);
      throw new Error('Imagery surface was destroyed during UE color preparation.');
    }
    this._modules.push(module);
    return module;
  }
  /**
   * @private Explicit original geometry/material/depth ABI; only the real fragment/profile layout and attachment format differ.
   */
  private async _preparePipeline(
    format: SurfaceColorFormat,
    module: ShaderModuleHandle,
    layout: PipelineLayoutRecord,
    vertex: ShaderModuleHandle = this._modules[0]!
  ): Promise<PipelineHandle<GPURenderPipeline>> {
    return await this._backend.pipelineCompiler.acquireRender({
      layout,
      vertex: {
        module: vertex,
        entryPoint: 'main',
        buffers: format === 'physical' ? this._physicalBuffers : surfaceBuffers,
      },
      fragment: {
        module,
        entryPoint: 'main',
        targets: [
          {
            format: format === 'presentation' ? this._backend.format : 'rgba16float',
            blend: {
              color: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
              alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
    });
  }
  /**
   * @private Prepare immutable Lambert/T variants only at a real color transition; every awaited module retains explicit late cleanup.
   */
  private async _preparePhysicalModules(
    lighting: GlobeLightingUniforms
  ): Promise<{ vertex: ShaderModuleHandle; fragment: ShaderModuleHandle }> {
    const atmosphere = lighting.variantKey;
    const helper = lighting.shaderCode;
    const vertex = await this._backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'imagerySurface.physical.vertex.' + atmosphere,
        stage: 'vertex',
        entryPoints: ['main'],
        code: helper + highLowCode + this._physicalVertexCode,
      }),
    });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(vertex);
      throw new Error('Imagery surface was destroyed during lighting preparation.');
    }
    this._modules.push(vertex);
    const fragment = await this._backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'imagerySurface.physical.fragment.' + atmosphere,
        stage: 'fragment',
        entryPoints: ['main'],
        code:
          helper +
          specializeImageryFragment(
            physicalFragmentCode.replace('/*ATMOSPHERE_ARGUMENT*/', lighting.shaderArguments),
            getImageryBatchLayout(2)
          ),
      }),
    });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(fragment);
      throw new Error('Imagery surface was destroyed during lighting preparation.');
    }
    this._modules.push(fragment);
    return { vertex, fragment };
  }
}
