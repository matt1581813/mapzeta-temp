// Four-stage solar-only chain adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../gpu/SceneColorTarget.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import { SunBloomResources } from './SunBloomResources.js';
import type { PreparedSolarBloomView, SolarBloomStage } from './SunBloomResources.js';

interface Stage {
  readonly pass: SunBloomResources;
  readonly binding: PreparedSolarBloomView;
  readonly output: SceneColorSnapshot;
}
export interface SolarBloomScreenRegion {
  readonly center: readonly number[];
  readonly radius: number;
}
/** Reduced bright/horizontal/vertical and full-size solar composite; all resources prepare atomically and encode on the caller's frame. */
export class SunBloomRenderer {
  private readonly _generation: number;
  private readonly _targets: SceneColorTarget[] = [];
  private readonly _passes: SunBloomResources[] = [];
  private readonly _stages: Stage[] = [];
  private _destroyed = false;
  private _ready = false;
  private _pending: Promise<void> | undefined;
  private readonly _photometry = [1, 1, 0.25, 0.1];
  private readonly _region = [0, 0, 0, 0.5];
  private readonly _reducedWidth: number;
  private readonly _reducedHeight: number;
  private readonly _horizontalExtent: number[];
  private readonly _verticalExtent: number[];
  private readonly _compositeExtent: number[];
  private _haloScale = 1;
  /**
   * @param backend Existing Scene GPU owner.
   * @param source Actual solar-only input, already occluded/transmitted as appropriate.
   * @param signal Local record cancellation; source parents outlive this consumer.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _source: SceneColorSnapshot,
    private readonly _signal?: AbortSignal
  ) {
    this._generation = _backend.deviceGeneration;
    const width = Math.ceil(_source.width / 8);
    const height = Math.ceil(_source.height / 8);
    this._reducedWidth = width;
    this._reducedHeight = height;
    this._horizontalExtent = [1 / width, 1 / height, _source.width / width, 0];
    this._verticalExtent = [1 / width, 1 / height, 0, _source.height / height];
    this._compositeExtent = [1 / _source.width, 1 / _source.height, 0, 0];
  }
  /**
   * @returns Same complete/rejected native preparation Promise.
   * @throws Synchronously after retirement; actual failure releases partial stages/targets.
   */
  prepare(): Promise<void> {
    this._check();
    this._pending ??= this._prepare().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._pending;
  }
  /**
   * @returns Complete full-size solar output only after all4stages prepare; no stale output is exposed after retirement.
   */
  get output(): SceneColorSnapshot | undefined {
    return this._ready && !this._destroyed ? this._targets[3]!.snapshot : undefined;
  }
  /** Apply original independent source-storage/display compensation at the actual configuration boundary.
   * @param exposureMultiplier Cached positive actual solar storage-to-exposed multiplier.
   * @returns No value; unchanged storage is retained, actual changes mark each fixed parameter slot dirty.
   * @throws RangeError for the original unsafe intermediate half-float storage bound.
   */
  configureExposure(exposureMultiplier: number): void {
    const storage = 1 / exposureMultiplier;
    if (
      !Number.isFinite(exposureMultiplier) ||
      exposureMultiplier <= 0 ||
      !Number.isFinite(storage) ||
      storage / 0.0722 > 32752
    ) {
      throw new RangeError('Solar bloom needs a representable independent storage scale.');
    }
    if (this._photometry[0] === exposureMultiplier) {
      return;
    }
    this._photometry[0] = exposureMultiplier;
    this._photometry[1] = storage;
    for (const stage of this._stages) {
      stage.pass.markChanged(stage.binding);
    }
  }
  /** Change the kernel and composite gain in the existing 48-byte stage slots.
   * @param radiusScale Effective disk-times-halo multiplier. The reduced blur supports [0.25, 4].
   * @param intensity Admitted independent intensity multiplier.
   */
  configureHalo(radiusScale: number, intensity: number): void {
    const scale = Math.min(4, Math.max(0.25, radiusScale));
    const gainOffset = intensity - 1;
    if (this._haloScale === scale && this._compositeExtent[3] === gainOffset) {
      return;
    }
    this._haloScale = scale;
    // Above 2×, one weight covers two adjacent texels. The inactive axis lane
    // uses -1 for paired taps and zero for the original single-texel taps.
    const pairTaps = scale > 2 ? -1 : 0;
    this._horizontalExtent[2] = this._source.width / (this._reducedWidth * scale);
    this._horizontalExtent[3] = pairTaps;
    this._verticalExtent[2] = pairTaps;
    this._verticalExtent[3] = this._source.height / (this._reducedHeight * scale);
    this._compositeExtent[3] = gainOffset;
    for (let index = 1; index < this._stages.length; index++) {
      const stage = this._stages[index]!;
      stage.pass.markChanged(stage.binding);
    }
  }
  /** Encode every actual stage, overwriting current output rather than carrying glow from another frame.
   * @param encoder Caller-owned original Scene encoder.
   * @param region Actual top-left projected center/radius; its owner routes radius0 to the direct consumer without calling this chain.
   * @returns No value; no allocation/configuration checks, stage descriptions, snapshots or submit/wait occur here.
   * @throws Original unprepared/retired owner or native pass failure.
   */
  encode(
    encoder: GPUCommandEncoder,
    region: SolarBloomScreenRegion,
    timestampWrites?: {
      readonly start: GPURenderPassTimestampWrites;
      readonly end: GPURenderPassTimestampWrites;
    }
  ): void {
    if (!this._ready || this._destroyed) {
      throw new Error(
        this._destroyed ? 'Solar bloom chain is destroyed.' : 'Solar bloom chain is not prepared.'
      );
    }
    if (
      this._region[0] !== region.center[0] ||
      this._region[1] !== region.center[1] ||
      this._region[2] !== region.radius
    ) {
      this._region[0] = region.center[0]!;
      this._region[1] = region.center[1]!;
      this._region[2] = region.radius;
      for (const stage of this._stages) {
        stage.pass.markChanged(stage.binding);
      }
    }
    const last = this._stages.length - 1;
    for (let index = 0; index < this._stages.length; index++) {
      const stage = this._stages[index]!;
      const writes =
        timestampWrites === undefined
          ? undefined
          : index === 0
            ? timestampWrites.start
            : index === last
              ? timestampWrites.end
              : undefined;
      stage.pass.encode(encoder, stage.output.view, stage.binding, writes);
    }
  }
  /**
   * @returns No value; retire consumers before targets, using Backend's actual active-frame retirement rather than waiting for GPU idle.
   */
  destroy(): void {
    this._destroyed = true;
    this._ready = false;
    for (const pass of this._passes) {
      pass.destroy();
    }
    this._passes.length = 0;
    this._stages.length = 0;
    for (const target of this._targets) {
      target.destroy();
    }
    this._targets.length = 0;
  }
  /**
   * @private Derive the two reduced dimensions and screen-pixel blur steps once per source generation.
   */
  private async _prepare(): Promise<void> {
    const source = this._source;
    const width = this._reducedWidth;
    const height = this._reducedHeight;
    for (let index = 0; index < 4; index++) {
      const target = new SceneColorTarget(this._backend);
      this._targets.push(target);
      target.publish(
        target.prepare({
          width: index === 3 ? source.width : width,
          height: index === 3 ? source.height : height,
          format: 'rgba16float',
        })
      );
    }
    const bright = this._targets[0]!.snapshot!;
    const horizontal = this._targets[1]!.snapshot!;
    const vertical = this._targets[2]!.snapshot!;
    const full = this._targets[3]!.snapshot!;
    await this._prepareStage('bright', source.view, source.view, bright, [1 / width, 1 / height, 0, 0]);
    await this._prepareStage('blur', bright.view, bright.view, horizontal, this._horizontalExtent);
    await this._prepareStage('blur', horizontal.view, horizontal.view, vertical, this._verticalExtent);
    await this._prepareStage('composite', source.view, vertical.view, full, this._compositeExtent);
    this._ready = true;
  }
  /**
   * @private A distinct fixed parameter address for each stage avoids in-flight overwrites; every material uses actual registered parents.
   */
  private async _prepareStage(
    stage: SolarBloomStage,
    source: GPUTextureView,
    bloom: GPUTextureView,
    output: SceneColorSnapshot,
    extentDirection: readonly number[]
  ): Promise<void> {
    const pass = new SunBloomResources(this._backend, {
      stage,
      source,
      bloom,
      colorFormat: 'rgba16float',
      signal: this._signal,
    });
    this._passes.push(pass);
    await pass.prepare();
    this._check();
    const binding = pass.prepareView({ extentDirection, photometry: this._photometry, region: this._region });
    this._stages.push({ pass, binding, output });
  }
  /**
   * @private Only actual asynchronous owner/device transitions require this proof.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Solar bloom chain is destroyed or stale.');
    }
    if (this._signal?.aborted) {
      throw new DOMException('Solar bloom preparation cancelled.', 'AbortError');
    }
  }
}
