import type { ModelDrawData } from '../../../shared/data/ModelAsset.js';
import type {
  ModelColorMode,
  NormalizedModelFeatureStyleEntry,
  NormalizedModelFeatureStylePatch,
  NormalizedModelFeatureTransform,
  NormalizedModelHighlightStyle,
  NormalizedModelOutlineStyle,
  NormalizedModelStyleTarget,
} from '../../../shared/protocol/ModelStyleProtocol.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { PreparedDrawBindings } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { ModelViewUniforms } from './ModelViewUniforms.js';
import type { OutlineGroupRegistry } from './OutlineGroupRegistry.js';
import type { StaticModelProgram } from './StaticModelProgram.js';

export interface GltfStyleLayer {
  show?: boolean | undefined;
  color?: readonly [number, number, number] | undefined;
  colorMode?: ModelColorMode | undefined;
  alpha?: number | undefined;
  highlight?: NormalizedModelHighlightStyle | undefined;
  outline?: NormalizedModelOutlineStyle | undefined;
  transform?: NormalizedModelFeatureTransform | undefined;
}

export interface GltfOutlineDrawItem {
  readonly draw: IndexedDraw;
  readonly cullMode: 0 | 1 | 2;
  readonly outlineGroupId: number;
}

type GltfCpuIndices = Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;

interface GltfDestructionDraw {
  readonly draw: GltfStyledDrawHost;
  readonly buffer: GPUBuffer;
  readonly scratch: GltfCpuIndices;
}

export interface GltfStyledSubDraw {
  readonly sourceIndices?: GltfCpuIndices;
  readonly indices: GPUBuffer;
  readonly slot: UniformPageSlot;
  readonly instanceBindings: PreparedDrawBindings;
  readonly values: {
    readonly color: number[];
    readonly anchorHigh: number[];
    readonly anchorLow: number[];
  };
  readonly uniformRevision: { value: number };
  readonly baseRgba: readonly [number, number, number, number];
  readonly translucent: boolean;
  readonly outlineGroupId: number;
  readonly command: IndexedDraw;
}

export interface GltfStyledDrawHost {
  readonly data: ModelDrawData;
  readonly geometry: {
    readonly positions: GPUBuffer;
    readonly indexFormat: GPUIndexFormat;
    readonly featureIds?: Uint32Array<ArrayBuffer> | undefined;
    readonly cpuIndices?: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | undefined;
  };
  readonly projectionSlot: UniformPageSlot;
  readonly projectionValues: { readonly mvp: Float64Array<ArrayBuffer> };
  readonly projectionRevision: { value: number };
  readonly command: IndexedDraw;
  readonly values: {
    readonly color: number[];
    readonly anchorHigh: number[];
    readonly anchorLow: number[];
  };
  readonly uniformRevision: { value: number };
  readonly mirrored: boolean;
  materialToken: object;
  styleHidden?: boolean;
  userStyleHidden?: boolean;
  destructionIndices?: GPUBuffer | undefined;
  styleTranslucent?: boolean;
  styleOutlineGroupId?: number;
  styledBaseRgba?: readonly [number, number, number, number] | undefined;
  styledSubDraws?: GltfStyledSubDraw[] | undefined;
}

export interface GltfModelStyleState {
  modelPatch?: GltfStyleLayer | undefined;
  readonly primitivePatches: Map<string, GltfStyleLayer>;
  readonly featurePatches: Map<string, GltfStyleLayer>;
  destroyedModel: boolean;
  readonly destroyedPrimitives: Set<string>;
  readonly destroyedFeatures: Set<string>;
}

function isEmpty(l: GltfStyleLayer): boolean {
  return (
    l.show === undefined &&
    l.color === undefined &&
    l.colorMode === undefined &&
    l.alpha === undefined &&
    l.highlight === undefined &&
    l.outline === undefined &&
    l.transform === undefined
  );
}

function hasVisualOverride(l: GltfStyleLayer): boolean {
  return (
    l.show !== undefined ||
    l.color !== undefined ||
    l.colorMode !== undefined ||
    l.alpha !== undefined ||
    l.highlight !== undefined ||
    l.outline !== undefined
  );
}

function patchLayer(
  existing: GltfStyleLayer | undefined,
  patch: NormalizedModelFeatureStylePatch | null
): GltfStyleLayer | undefined {
  if (patch === null) {
    return undefined;
  }
  const next: GltfStyleLayer = existing === undefined ? {} : { ...existing };
  if (patch.show !== undefined) {
    next.show = patch.show === null ? undefined : patch.show;
  }
  if (patch.color !== undefined) {
    next.color = patch.color === null ? undefined : patch.color;
  }
  if (patch.colorMode !== undefined) {
    next.colorMode = patch.colorMode === null ? undefined : patch.colorMode;
  }
  if (patch.alpha !== undefined) {
    next.alpha = patch.alpha === null ? undefined : patch.alpha;
  }
  if (patch.highlight !== undefined) {
    next.highlight = patch.highlight === null ? undefined : patch.highlight;
  }
  if (patch.outline !== undefined) {
    next.outline = patch.outline === null ? undefined : patch.outline;
  }
  if (patch.transform !== undefined) {
    next.transform = patch.transform === null ? undefined : patch.transform;
  }
  return isEmpty(next) ? undefined : next;
}

function mergeLayers(a?: GltfStyleLayer, b?: GltfStyleLayer, c?: GltfStyleLayer): GltfStyleLayer {
  return {
    show: c?.show ?? b?.show ?? a?.show,
    color: c?.color ?? b?.color ?? a?.color,
    colorMode: c?.colorMode ?? b?.colorMode ?? a?.colorMode,
    alpha: c?.alpha ?? b?.alpha ?? a?.alpha,
    highlight: c?.highlight ?? b?.highlight ?? a?.highlight,
    outline: c?.outline ?? b?.outline ?? a?.outline,
    transform: c?.transform ?? b?.transform ?? a?.transform,
  };
}

function evaluateLinearRgba(
  assetColor: readonly [number, number, number, number],
  layer: GltfStyleLayer
): readonly [number, number, number, number] {
  let r = assetColor[0];
  let g = assetColor[1];
  let b = assetColor[2];
  let a = assetColor[3];
  if (layer.color !== undefined) {
    if (layer.colorMode === 'tint') {
      r *= layer.color[0];
      g *= layer.color[1];
      b *= layer.color[2];
    } else {
      r = layer.color[0];
      g = layer.color[1];
      b = layer.color[2];
    }
  }
  if (layer.alpha !== undefined) {
    a = layer.alpha;
  }
  if (layer.highlight !== undefined) {
    const hl = layer.highlight;
    const hr = hl.color[0] * hl.intensity;
    const hg = hl.color[1] * hl.intensity;
    const hb = hl.color[2] * hl.intensity;
    const t = hl.blend;
    r = r + (hr - r) * t;
    g = g + (hg - g) * t;
    b = b + (hb - b) * t;
  }
  return [r, g, b, a];
}

function primitiveKey(node: number | undefined, mesh: number | undefined, prim: number): string {
  return `${node ?? '*'}:${mesh ?? '*'}:${prim}`;
}

function featureKey(prim: number | undefined, featureId: number | bigint): string {
  return `${prim ?? '*'}:${featureId.toString()}`;
}

function resolvePrimitiveLayer(state: GltfModelStyleState, data: ModelDrawData): GltfStyleLayer | undefined {
  const prim = data.sourcePrimitive ?? data.geometry;
  const k1 = primitiveKey(data.sourceNode, data.sourceMesh, prim);
  const k2 = primitiveKey(undefined, data.sourceMesh, prim);
  const k3 = primitiveKey(undefined, undefined, prim);
  return mergeLayers(
    state.primitivePatches.get(k3),
    state.primitivePatches.get(k2),
    state.primitivePatches.get(k1)
  );
}

/**
 * Manages 3-tier (model -> primitive -> EXT_mesh_features featureId) styling for static glTF models,
 * sharing OutlineGroupRegistry with unified Nanite and using on-demand sub-index splits for mixed-feature draws.
 */
export class GltfStyleController {
  private readonly _models = new Map<number, GltfModelStyleState>();
  private readonly _destructionDraws = new Map<number, GltfDestructionDraw[]>();

  private _getOrCreateState(modelId: number): GltfModelStyleState {
    let state = this._models.get(modelId);
    if (state === undefined) {
      state = {
        primitivePatches: new Map(),
        featurePatches: new Map(),
        destroyedModel: false,
        destroyedPrimitives: new Set(),
        destroyedFeatures: new Set(),
      };
      this._models.set(modelId, state);
    }
    return state;
  }

  private _hasMasks(state: GltfModelStyleState): boolean {
    return state.destroyedModel || state.destroyedPrimitives.size !== 0 || state.destroyedFeatures.size !== 0;
  }

  private _primitiveDestroyed(state: GltfModelStyleState, data: ModelDrawData): boolean {
    const prim = data.sourcePrimitive ?? data.geometry;
    return (
      state.destroyedModel ||
      state.destroyedPrimitives.has(primitiveKey(undefined, undefined, prim)) ||
      state.destroyedPrimitives.has(primitiveKey(undefined, data.sourceMesh, prim)) ||
      state.destroyedPrimitives.has(primitiveKey(data.sourceNode, undefined, prim)) ||
      state.destroyedPrimitives.has(primitiveKey(data.sourceNode, data.sourceMesh, prim))
    );
  }

  /**
   * Allocate private index storage before the frame transaction. Do not
   * replace the current draw's index buffer during preparation.
   */
  prepareDestructionDraws(modelId: number, draws: readonly GltfStyledDrawHost[]): void {
    if (this._destructionDraws.has(modelId)) {
      return;
    }

    const prepared: GltfDestructionDraw[] = [];

    try {
      for (const draw of draws) {
        const source = draw.geometry.cpuIndices;
        if (source === undefined) {
          throw new Error('Static glTF destruction requires retained CPU indices.');
        }

        const byteLength = Math.max(4, Math.ceil(source.byteLength / 4) * 4);
        const buffer = this._backend.createBufferResource({
          label: 'glTF private destruction indices',
          size: byteLength,
          usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        });

        const scratch =
          source instanceof Uint32Array ? new Uint32Array(byteLength / 4) : new Uint16Array(byteLength / 2);

        prepared.push({ draw, buffer, scratch });
        draw.userStyleHidden ??= draw.styleHidden ?? false;
      }
    } catch (error) {
      for (const entry of prepared) {
        this._backend.releaseBufferResource(entry.buffer);
      }
      throw error;
    }

    this._destructionDraws.set(modelId, prepared);
  }

  setDestructionMasks(
    modelId: number,
    targets: readonly NormalizedModelStyleTarget[],
    masked: boolean
  ): boolean {
    const state = masked ? this._getOrCreateState(modelId) : this._models.get(modelId);
    if (state === undefined) {
      return false;
    }

    let changed = false;

    for (const target of targets) {
      if (target.modelId !== modelId) {
        continue;
      }

      if (target.kind === 'model' || target.kind === 'component') {
        if (state.destroyedModel !== masked) {
          state.destroyedModel = masked;
          changed = true;
        }
        continue;
      }

      const entries = target.kind === 'primitive' ? state.destroyedPrimitives : state.destroyedFeatures;

      const key =
        target.kind === 'primitive'
          ? primitiveKey(target.sourceNode, target.sourceMesh, target.sourcePrimitive)
          : featureKey(target.sourcePrimitive, target.featureId);

      if (masked) {
        if (!entries.has(key)) {
          entries.add(key);
          changed = true;
        }
      } else if (entries.delete(key)) {
        changed = true;
      }
    }

    if (changed) {
      this._refreshDestructionDraws(modelId);
    }

    return changed;
  }

  clearDestructionMasks(modelId: number): boolean {
    const state = this._models.get(modelId);

    if (state === undefined || !this._hasMasks(state)) {
      return false;
    }

    state.destroyedModel = false;
    state.destroyedPrimitives.clear();
    state.destroyedFeatures.clear();

    this._refreshDestructionDraws(modelId);
    return true;
  }

  /**
   * A private buffer preserves the geometry shared by other placements.
   * Degenerate masked triangles keep indirect index counts and prepared
   * surface commands valid across commit and rollback.
   */
  private _writeMaskedIndices(
    state: GltfModelStyleState,
    draw: GltfStyledDrawHost,
    source: GltfCpuIndices,
    destination: GPUBuffer,
    scratch: GltfCpuIndices,
    primitiveDestroyed: boolean
  ): void {
    const featureIds = draw.geometry.featureIds;
    const prim = draw.data.sourcePrimitive ?? draw.data.geometry;
    const nullId = draw.data.nullFeatureId;

    scratch.set(source);

    if (primitiveDestroyed) {
      scratch.fill(0, 0, source.length);
    } else if (featureIds !== undefined && state.destroyedFeatures.size !== 0) {
      for (let i = 0; i + 2 < source.length; i += 3) {
        const fid = featureIds[source[i]!];
        if (
          fid !== undefined &&
          fid !== nullId &&
          (state.destroyedFeatures.has(featureKey(undefined, fid)) ||
            state.destroyedFeatures.has(featureKey(prim, fid)))
        ) {
          scratch[i] = 0;
          scratch[i + 1] = 0;
          scratch[i + 2] = 0;
        }
      }
    }

    // WebGPU requires a multiple of four bytes, including odd uint16 counts.
    const byteLength = Math.ceil(source.byteLength / 4) * 4;
    this._backend.device.queue.writeBuffer(destination, 0, scratch.buffer, 0, byteLength);
  }

  private _refreshDestructionDraws(modelId: number): void {
    const prepared = this._destructionDraws.get(modelId);
    if (prepared === undefined) {
      return;
    }

    const state = this._models.get(modelId);
    const hasMasks = state !== undefined && this._hasMasks(state);

    for (const entry of prepared) {
      const draw = entry.draw;
      const primitiveDestroyed = state !== undefined && this._primitiveDestroyed(state, draw.data);

      draw.styleHidden = Boolean(draw.userStyleHidden) || primitiveDestroyed;

      if (state !== undefined && hasMasks) {
        this._writeMaskedIndices(
          state,
          draw,
          draw.geometry.cpuIndices!,
          entry.buffer,
          entry.scratch,
          primitiveDestroyed
        );
        draw.destructionIndices = entry.buffer;
      } else {
        draw.destructionIndices = undefined;
      }

      if (draw.styledSubDraws !== undefined) {
        for (const sub of draw.styledSubDraws) {
          const source = sub.sourceIndices;
          if (source === undefined) {
            continue;
          }

          if (state !== undefined && hasMasks) {
            this._writeMaskedIndices(state, draw, source, sub.indices, entry.scratch, primitiveDestroyed);
          } else {
            entry.scratch.set(source);
            this._backend.device.queue.writeBuffer(
              sub.indices,
              0,
              entry.scratch.buffer,
              0,
              Math.ceil(source.byteLength / 4) * 4
            );
          }
        }
      }
    }
  }

  private _releaseDestructionDraws(modelId: number): void {
    const prepared = this._destructionDraws.get(modelId);
    if (prepared === undefined) {
      return;
    }

    for (const entry of prepared) {
      entry.draw.destructionIndices = undefined;
      this._backend.releaseBufferResource(entry.buffer);
    }

    this._destructionDraws.delete(modelId);
  }

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _outlines: OutlineGroupRegistry
  ) {}

  /** Apply incremental patches to a glTF model's logical style table. */
  applyLogicalEntries(modelId: number, entries: readonly NormalizedModelFeatureStyleEntry[]): boolean {
    const state = this._getOrCreateState(modelId);
    let changed = false;
    for (const { target, style } of entries) {
      if (target.kind === 'model' || target.kind === 'component') {
        state.modelPatch = patchLayer(state.modelPatch, style);
        changed = true;
      } else if (target.kind === 'primitive') {
        const key = primitiveKey(target.sourceNode, target.sourceMesh, target.sourcePrimitive);
        const next = patchLayer(state.primitivePatches.get(key), style);
        if (next === undefined) {
          state.primitivePatches.delete(key);
        } else {
          state.primitivePatches.set(key, next);
        }
        changed = true;
      } else if (target.kind === 'feature') {
        const key = featureKey(target.sourcePrimitive, target.featureId);
        const next = patchLayer(state.featurePatches.get(key), style);
        if (next === undefined) {
          state.featurePatches.delete(key);
        } else {
          state.featurePatches.set(key, next);
        }
        changed = true;
      }
    }
    if (
      state.modelPatch === undefined &&
      state.primitivePatches.size === 0 &&
      state.featurePatches.size === 0 &&
      !this._hasMasks(state)
    ) {
      this._models.delete(modelId);
    }
    return changed;
  }

  /** Clear logical style overrides for a glTF model (entirely or specific targets). */
  clearLogical(modelId: number, targets?: readonly NormalizedModelStyleTarget[]): boolean {
    const state = this._models.get(modelId);
    if (state === undefined) {
      return false;
    }
    if (targets !== undefined && targets.length > 0) {
      return this.applyLogicalEntries(
        modelId,
        targets.map((target) => ({ target, style: null }))
      );
    }
    state.modelPatch = undefined;
    state.primitivePatches.clear();
    state.featurePatches.clear();

    if (!this._hasMasks(state)) {
      this._models.delete(modelId);
    }

    return true;
  }

  /** Whether the model currently has any explicit per-model, per-primitive, or per-feature manual transform. */
  hasModelManualTransforms(modelId: number): boolean {
    const state = this._models.get(modelId);
    if (state === undefined) {
      return false;
    }
    if (state.modelPatch?.transform !== undefined) {
      return true;
    }
    for (const layer of state.primitivePatches.values()) {
      if (layer.transform !== undefined) {
        return true;
      }
    }
    for (const layer of state.featurePatches.values()) {
      if (layer.transform !== undefined) {
        return true;
      }
    }
    return false;
  }

  /** Resolve the winning manual transform override (model -> primitive -> feature) for one glTF draw/feature. */
  resolveManualTransform(
    modelId: number,
    data: ModelDrawData,
    featureId: number | undefined
  ): NormalizedModelFeatureTransform | undefined {
    const state = this._models.get(modelId);
    if (state === undefined) {
      return undefined;
    }
    const primLayer = resolvePrimitiveLayer(state, data);
    let result = primLayer?.transform ?? state.modelPatch?.transform;
    if (featureId !== undefined && state.featurePatches.size > 0) {
      const primId = data.sourcePrimitive ?? data.geometry;
      const wild = state.featurePatches.get(featureKey(undefined, featureId));
      const exact = state.featurePatches.get(featureKey(primId, featureId));
      result = exact?.transform ?? wild?.transform ?? result;
    }
    return result;
  }

  /** Release all sub-draw GPU resources and outline group refs owned by one glTF draw. */
  releaseDrawResources(
    draw: GltfStyledDrawHost,
    pages: UniformPageSet | undefined,
    program: StaticModelProgram | undefined
  ): void {
    if (draw.styleOutlineGroupId !== undefined && draw.styleOutlineGroupId > 0) {
      this._outlines.release(draw.styleOutlineGroupId);
      draw.styleOutlineGroupId = 0;
    }
    if (draw.styledSubDraws !== undefined) {
      for (const sub of draw.styledSubDraws) {
        if (sub.outlineGroupId > 0) {
          this._outlines.release(sub.outlineGroupId);
        }
        this._backend.releaseBufferResource(sub.indices);
        program?.bindings.release(sub.instanceBindings);
        pages?.release(sub.slot);
      }
      draw.styledSubDraws = undefined;
    }
  }

  /** Synchronize GPU uniforms, OIT routing, outline refs, and optional sub-index splits for one glTF model. */
  async syncModelDraws(
    modelId: number,
    draws: readonly GltfStyledDrawHost[],
    pages: UniformPageSet | undefined,
    program: StaticModelProgram | undefined,
    view: ModelViewUniforms | undefined,
    colorFormat: SurfaceColorFormat,
    colorScale: number
  ): Promise<{ needsOit: boolean }> {
    const state = this._models.get(modelId);
    let needsOit = false;

    if (state !== undefined && this._hasMasks(state)) {
      this.prepareDestructionDraws(modelId, draws);
    }

    for (const draw of draws) {
      this.releaseDrawResources(draw, pages, program);
      const assetColor = draw.data.color;
      const winding: 0 | 1 | 2 = draw.data.doubleSided ? 2 : draw.mirrored ? 1 : 0;

      if (state === undefined) {
        draw.userStyleHidden = false;
        draw.styleHidden = false;
        draw.styleTranslucent = false;
        draw.styledBaseRgba = undefined;
        draw.command.glassWinding = undefined;
        for (let c = 0; c < 3; c++) {
          draw.values.color[c] = assetColor[c]! * colorScale;
        }
        draw.values.color[3] = assetColor[3]!;
        draw.uniformRevision.value++;
        draw.materialToken = {};
        continue;
      }

      const primLayer = resolvePrimitiveLayer(state, draw.data);
      const baseLayer = mergeLayers(state.modelPatch, primLayer);
      const primId = draw.data.sourcePrimitive ?? draw.data.geometry;

      // Check whether any per-vertex EXT_mesh_features overrides apply to this draw.
      const featureIds = draw.geometry.featureIds;
      const cpuIndices = draw.geometry.cpuIndices;
      const relevantFeatureOverrides = new Map<number, GltfStyleLayer>();
      if (featureIds !== undefined && state.featurePatches.size > 0) {
        for (const [k, layer] of state.featurePatches) {
          if (!hasVisualOverride(layer)) {
            continue;
          }
          const sep = k.indexOf(':');
          const scope = k.slice(0, sep);
          if (scope !== '*' && Number(scope) !== primId) {
            continue;
          }
          const fidNum = Number(k.slice(sep + 1));
          if (Number.isSafeInteger(fidNum) && fidNum >= 0 && fidNum <= 0xffffffff) {
            const existing = relevantFeatureOverrides.get(fidNum);
            relevantFeatureOverrides.set(
              fidNum,
              scope === '*' ? mergeLayers(layer, existing) : mergeLayers(existing, layer)
            );
          }
        }
      }

      if (
        relevantFeatureOverrides.size > 0 &&
        featureIds !== undefined &&
        cpuIndices !== undefined &&
        pages !== undefined &&
        program !== undefined &&
        view !== undefined
      ) {
        // Group triangles by resolved style bucket so hidden/alpha==0 triangles are dropped completely (click-through!).
        const buckets = new Map<
          string,
          { layer: GltfStyleLayer; rgba: readonly [number, number, number, number]; tris: number[] }
        >();
        const nullId = draw.data.nullFeatureId;
        const triCount = Math.floor(cpuIndices.length / 3);
        for (let t = 0; t < triCount; t++) {
          const i0 = cpuIndices[t * 3]!;
          const i1 = cpuIndices[t * 3 + 1]!;
          const i2 = cpuIndices[t * 3 + 2]!;
          const fid = featureIds[i0];
          const fLayer = fid !== undefined && fid !== nullId ? relevantFeatureOverrides.get(fid) : undefined;
          const resolved = mergeLayers(baseLayer, fLayer);
          const rgba = evaluateLinearRgba(assetColor, resolved);
          if (resolved.show === false || rgba[3] <= 0) {
            continue;
          }
          const outlineKey = resolved.outline
            ? `${resolved.outline.color.join(',')}|${resolved.outline.width}|${resolved.outline.xray ? 1 : 0}|${resolved.outline.occludedColor.join(',')}|${resolved.outline.xrayDash ? 1 : 0}|${resolved.outline.xrayFillAlpha}`
            : '';
          const bKey = `${rgba[0].toFixed(4)}:${rgba[1].toFixed(4)}:${rgba[2].toFixed(4)}:${rgba[3].toFixed(4)}:${outlineKey}`;
          let bucket = buckets.get(bKey);
          if (bucket === undefined) {
            bucket = { layer: resolved, rgba, tris: [] };
            buckets.set(bKey, bucket);
          }
          bucket.tris.push(i0, i1, i2);
        }

        draw.userStyleHidden = true;
        draw.styleHidden = true;
        draw.styleTranslucent = false;
        draw.command.glassWinding = undefined;
        const subDraws: GltfStyledSubDraw[] = [];
        const use32 = draw.geometry.indexFormat === 'uint32';

        for (const bucket of buckets.values()) {
          if (bucket.tris.length === 0) {
            continue;
          }
          const typed = use32 ? new Uint32Array(bucket.tris) : new Uint16Array(bucket.tris);
          const byteLength = Math.max(4, Math.ceil(typed.byteLength / 4) * 4);
          const idxBuf = this._backend.createBufferResource({
            label: 'gltf styled feature sub-indices',
            size: byteLength,
            usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
          });
          if (typed.byteLength === byteLength) {
            this._backend.device.queue.writeBuffer(idxBuf, 0, typed);
          } else {
            const aligned = new Uint16Array(byteLength / 2);
            aligned.set(typed);
            this._backend.device.queue.writeBuffer(idxBuf, 0, aligned);
          }
          const slot = pages.allocate();
          const values = {
            anchorHigh: [...draw.values.anchorHigh],
            anchorLow: [...draw.values.anchorLow],
            color: [
              bucket.rgba[0] * colorScale,
              bucket.rgba[1] * colorScale,
              bucket.rgba[2] * colorScale,
              bucket.rgba[3],
            ],
          };
          const uniformRevision = { value: 1 };
          const instanceBindings = await program.bindings.prepare({
            uniforms: {
              model: { pages, slot, values, revision: uniformRevision },
              modelProjection: {
                pages: view.modelPages,
                slot: draw.projectionSlot,
                values: draw.projectionValues,
                revision: draw.projectionRevision,
              },
            },
          });
          const translucent = bucket.rgba[3] < 1;
          if (translucent) {
            needsOit = true;
          }
          const outlineGroupId =
            bucket.layer.outline !== undefined ? this._outlines.acquire(bucket.layer.outline) : 0;
          const command: IndexedDraw = {
            pipeline: program.pipeline(draw.data.doubleSided, draw.mirrored, colorFormat),
            bindings: view.combine(instanceBindings),
            positions: draw.geometry.positions,
            indices: idxBuf,
            indexFormat: draw.geometry.indexFormat,
            indexCount: bucket.tris.length,
            ...(translucent ? { glassWinding: winding } : {}),
          };
          subDraws.push({
            sourceIndices: typed,
            indices: idxBuf,
            slot,
            instanceBindings,
            values,
            uniformRevision,
            baseRgba: bucket.rgba,
            translucent,
            outlineGroupId,
            command,
          });
        }
        draw.styledSubDraws = subDraws;
        draw.materialToken = {};
        continue;
      }

      // Fast primitive-level styling path (0 buffer allocations).
      const rgba = evaluateLinearRgba(assetColor, baseLayer);
      const hidden = baseLayer.show === false || rgba[3] <= 0;
      const translucent = !hidden && rgba[3] < 1;
      draw.userStyleHidden = hidden;
      draw.styleHidden = hidden || this._primitiveDestroyed(state, draw.data);
      draw.styleTranslucent = translucent;
      draw.styledBaseRgba = rgba;
      draw.command.glassWinding = translucent ? winding : undefined;
      if (translucent) {
        needsOit = true;
      }
      draw.styleOutlineGroupId =
        !hidden && baseLayer.outline !== undefined ? this._outlines.acquire(baseLayer.outline) : 0;
      draw.values.color[0] = rgba[0] * colorScale;
      draw.values.color[1] = rgba[1] * colorScale;
      draw.values.color[2] = rgba[2] * colorScale;
      draw.values.color[3] = rgba[3];
      draw.uniformRevision.value++;
      draw.materialToken = {};
    }

    this._refreshDestructionDraws(modelId);
    return { needsOit };
  }

  /** Refresh HDR scale / pipeline format on styled draws & sub-draws when colorFormat changes. */
  adoptColorFormat(
    draws: readonly GltfStyledDrawHost[],
    program: StaticModelProgram,
    format: SurfaceColorFormat,
    scale: number
  ): void {
    for (const draw of draws) {
      if (draw.styledBaseRgba !== undefined) {
        draw.values.color[0] = draw.styledBaseRgba[0] * scale;
        draw.values.color[1] = draw.styledBaseRgba[1] * scale;
        draw.values.color[2] = draw.styledBaseRgba[2] * scale;
        draw.values.color[3] = draw.styledBaseRgba[3];
        draw.uniformRevision.value++;
      }
      if (draw.styledSubDraws !== undefined) {
        const pipeline = program.pipeline(draw.data.doubleSided, draw.mirrored, format);
        for (const sub of draw.styledSubDraws) {
          sub.command.pipeline = pipeline;
          sub.values.color[0] = sub.baseRgba[0] * scale;
          sub.values.color[1] = sub.baseRgba[1] * scale;
          sub.values.color[2] = sub.baseRgba[2] * scale;
          sub.values.color[3] = sub.baseRgba[3];
          sub.uniformRevision.value++;
        }
      }
    }
  }

  /** Sync updated anchorHigh/anchorLow to styled sub-draws when a glTF model moves via configure({ modelMatrix }). */
  syncDrawAnchors(draw: GltfStyledDrawHost): void {
    if (draw.styledSubDraws === undefined) {
      return;
    }
    for (const sub of draw.styledSubDraws) {
      sub.values.anchorHigh[0] = draw.values.anchorHigh[0]!;
      sub.values.anchorHigh[1] = draw.values.anchorHigh[1]!;
      sub.values.anchorHigh[2] = draw.values.anchorHigh[2]!;
      sub.values.anchorHigh[3] = draw.values.anchorHigh[3]!;
      sub.values.anchorLow[0] = draw.values.anchorLow[0]!;
      sub.values.anchorLow[1] = draw.values.anchorLow[1]!;
      sub.values.anchorLow[2] = draw.values.anchorLow[2]!;
      sub.values.anchorLow[3] = draw.values.anchorLow[3]!;
      sub.uniformRevision.value++;
    }
  }

  /** Collect all currently visible glTF draws/sub-draws that have an active outline group for SelectionOutlinePass. */
  collectOutlineDraws(draws: readonly GltfStyledDrawHost[], out: GltfOutlineDrawItem[]): void {
    for (const draw of draws) {
      const cullMode: 0 | 1 | 2 = draw.data.doubleSided ? 2 : draw.mirrored ? 1 : 0;
      if (draw.styledSubDraws !== undefined) {
        for (const sub of draw.styledSubDraws) {
          if (sub.outlineGroupId > 0) {
            out.push({ draw: sub.command, cullMode, outlineGroupId: sub.outlineGroupId });
          }
        }
        continue;
      }
      if (
        !(draw.userStyleHidden ?? draw.styleHidden) &&
        draw.styleOutlineGroupId !== undefined &&
        draw.styleOutlineGroupId > 0
      ) {
        out.push({ draw: draw.command, cullMode, outlineGroupId: draw.styleOutlineGroupId });
      }
    }
  }

  removeModel(modelId: number): void {
    this._releaseDestructionDraws(modelId);
    this._models.delete(modelId);
  }

  destroy(): void {
    for (const modelId of this._destructionDraws.keys()) {
      this._releaseDestructionDraws(modelId);
    }
    this._models.clear();
  }
}
