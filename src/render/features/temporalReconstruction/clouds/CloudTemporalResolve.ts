import { waitForRenderPreparations } from '../../../pipeline/waitForRenderPreparations.js';
import distantComposite from '../../weather/shaders/weatherDistantComposite.wgsl';
import weatherResolve from '../../weather/shaders/weatherTemporalResolve.wgsl';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { CloudScenePass } from '../../volume/clouds/CloudScenePass.js';
import {
  WEATHER_ANGULAR_SIDE,
  WEATHER_RAY_PARTITIONS,
  weatherDistantStride,
  type CloudViewOptions,
  type CloudViewPass,
} from '../../volume/clouds/CloudViewPass.js';
import { PostProcessColorPass } from '../../postProcess/PostProcessColorPass.js';
import { CloudTemporalHistory, type CloudTemporalFrame } from './CloudTemporalHistory.js';
import {
  CloudTemporalParameters,
  cloudTemporalDefaults,
  cloudTemporalUniforms,
  type CloudTemporalConfiguration,
} from './CloudTemporalParameters.js';
import depth from '../../../gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import resolve from './shaders/cloudTemporalResolve.wgsl';
import variance from './shaders/cloudVarianceClip.wgsl';
import geometry from '../../volume/clouds/shaders/cloudGeometryMath.wgsl';
import statistics from '../../denoising/shaders/temporalStatistics.wgsl';

/** One fixed read/write role, prepared once; textureLoad avoids FP32 filtering requirements. */
class CloudResolveRole extends PostProcessColorPass {
  /** Encode into a distinct full history pair using the shared frame parameter values.
   * @param encoder Original Backend encoder.
   * @param output Fixed opposite history role.
   * @returns No value; uploads the necessary 496-byte numeric frame block.
   */
  encode(encoder: GPUCommandEncoder, output: CloudTemporalFrame): void {
    this.encodePrepared(
      encoder,
      output.color.view,
      true,
      output.front.view,
      output.complete.view,
      output.moments.view
    );
  }
}

class DistantWeatherComposite extends PostProcessColorPass {
  private _initialized = false;

  encode(encoder: GPUCommandEncoder, color: GPUTextureView, guide: GPUTextureView): void {
    this.encodePrepared(encoder, color, !this._initialized, guide);
    this._initialized = true;
  }
}

/** Private low march -> full resolve -> selective target-ray repair. Owns no rAF, encoder or submit. */
export class CloudTemporalResolve {
  readonly history: CloudTemporalHistory;
  readonly parameters: CloudTemporalParameters;
  private readonly _roles: CloudResolveRole[] = [];
  private _view: CloudViewPass | undefined;
  private _distant: CloudViewPass | undefined;
  private _distantTexture: GPUTexture | undefined;
  private readonly _distantLayers: GPUTextureView[] = [];
  private _segmentTexture: GPUTexture | undefined;
  private _segmentColor: GPUTextureView | undefined;
  private _segmentDepth: GPUTextureView | undefined;
  private _distantComposite: DistantWeatherComposite | undefined;
  private _angularFrame = 0;
  private _encodedAngularFrame = 0;
  private _updatingCache = false;
  private _weatherRevision = -1;
  private _repair: CloudViewPass | undefined;
  private _destroyed = false;
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _scene: CloudScenePass,
    readonly inputs: CloudViewOptions,
    configuration: CloudTemporalConfiguration
  ) {
    this.history = new CloudTemporalHistory(
      _backend,
      inputs.source,
      _scene.weatherGpu?.pipeline.cloudBufferFormat
    );
    try {
      this.parameters = new CloudTemporalParameters(this.history, configuration);
    } catch (error) {
      this.history.destroy();
      throw error;
    }
  }
  /** Prepare a complete replacement before retiring an old extent owner.
   * @param backend Existing Backend.
   * @param scene Same-Backend cloud Scene parent.
   * @param inputs Same full-extent source/coverage/depth raster inputs; caller retains their lifetime.
   * @param configuration Fixed pixel-reprojection and RGB clipping controls.
   * @returns Prepared low signal and two fixed full read/write roles.
   * @throws Error Actual preparation/cancellation failure; all established ownership is retired.
   */
  static async create(
    backend: WebGPUBackend,
    scene: CloudScenePass,
    inputs: CloudViewOptions,
    configuration: CloudTemporalConfiguration = cloudTemporalDefaults
  ): Promise<CloudTemporalResolve> {
    if (scene.options.backend !== backend) {
      throw new Error('Cloud temporal Scene must share the Backend.');
    }
    const owner = new CloudTemporalResolve(backend, scene, inputs, configuration);
    try {
      await owner._prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /** Full cloud-only destination for this transaction; consumers combine before settle.
   * @returns Fixed current write-role signal, never a background-composited texture.
   */
  get output(): CloudTemporalFrame {
    return this.history.frames[this.history.writeIndex];
  }
  /** Capture the raster camera used by the same opaque depth and Scene beginFrame.
   * @param view Actual synchronous FrameView.
   * @returns No value; no resource creation.
   */
  beginFrame(view: FrameView, jitter?: Float64Array): void {
    this.history.beginFrame(view, jitter);
  }
  /** Encode Bayer pixels, resolve complete rays, then repair current truncated target rays.
   * @param encoder Original active Scene encoder after encodeShadows and opaque inputs.
   * @returns No value; only a fully encoded cloud frame can advance history.
   * @throws Error Lifecycle misuse or actual native encode failure; caller aborts that FrameTransaction.
   */
  encode(encoder: GPUCommandEncoder): void {
    this.history.assertCanEncode();
    let gridSpacing = WEATHER_ANGULAR_SIDE;
    if (this._distant) {
      const h = this.history;
      const stable = h.valid && h.currentCamera.sharesView(h.previousCamera);
      const gpu = this._scene.weatherGpu!;
      const revision = gpu.system.revision;
      const updating = gpu.schedule.densityDirty || gpu.schedule.slicesRemaining > 0;
      // Bit-reversed Morton order completes nested angular lattices after 1, 4, 16 and 64 accepted frames.
      // Rays lit before a cache sweep completed cannot share a lattice with its final transmissions.
      const frame =
        stable && revision === this._weatherRevision && updating === this._updatingCache
          ? this._angularFrame
          : 0;
      const phase = updating ? frame & 15 : frame;
      const x = (((phase & 1) << 2) | ((phase & 4) >> 1) | ((phase & 16) >> 4)) + 3;
      const y = (((phase & 2) << 1) | ((phase & 8) >> 2) | ((phase & 32) >> 5)) + 3;
      const slot = (x & 7) + (y & 7) * WEATHER_ANGULAR_SIDE;
      this._encodedAngularFrame = frame + 1;
      gridSpacing = !updating && frame >= 63 ? 1 : frame >= 15 ? 2 : frame >= 3 ? 4 : 8;
      this._updatingCache = updating;
      this._weatherRevision = revision;
      this.parameters.values.rejection[1] = stable ? (gridSpacing === 1 ? 2 : 1) : 0;
      this._distant.setTemporalPhase(h.phase, slot, gridSpacing, h.currentCamera.jitter);
      this._scene.encode(encoder, this._distant, this._segmentColor!, this._segmentDepth!);
      this._distantComposite!.encode(
        encoder,
        this._distantLayers[2 * slot]!,
        this._distantLayers[2 * slot + 1]!
      );
    }
    this._view!.setTemporalPhase(this.history.phase, 0, gridSpacing, this.history.currentCamera.jitter);
    this._scene.encode(
      encoder,
      this._view!,
      this.history.current.color.view,
      this.history.current.front.view,
      this.history.current.truncatedLimit.view
    );
    this.parameters.update(this._scene.coordinates, this._scene.currentParameters, this._scene.currentShell);
    this._roles[this.history.readIndex]!.encode(encoder, this.output);
    this._repair!.setTemporalPhase(this.history.phase);
    this._scene.encode(
      encoder,
      this._repair!,
      this.output.color.view,
      this.output.front.view,
      this.output.complete.view,
      this.output.moments.view
    );
    this.history.markEncoded();
  }
  /**
   * @returns Whether the original submit accepted a real encoded cloud frame; call in the transaction finally.
   */
  settle(): boolean {
    const accepted = this.history.settle();
    if (accepted) {
      this._angularFrame = this._encodedAngularFrame;
    }
    return accepted;
  }
  /**
   * @param reason Actual camera cut or signal/content/light generation event.
   * @returns No value; retains resources and phase.
   */
  invalidate(reason: string): void {
    this.history.invalidate(reason);
  }
  /** Retire consumers before their texture parents and caller-owned raster inputs.
   * @returns No value; also handles partial preparation and late cancellation.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const role of this._roles) {
      role.destroy();
    }
    this._roles.length = 0;
    if (this._view) {
      this._scene.releaseView(this._view);
    }
    this._view = undefined;
    if (this._repair) {
      this._scene.releaseView(this._repair);
    }
    this._repair = undefined;
    if (this._distant) {
      this._scene.releaseView(this._distant);
      this._distant = undefined;
    }
    this._distantComposite?.destroy();
    if (this._segmentTexture && !this._backend.destroyed) {
      this._backend.releaseTextureResource(this._segmentTexture);
    }
    if (this._distantTexture && !this._backend.destroyed) {
      this._backend.releaseTextureResource(this._distantTexture);
    }
    this._distantTexture = undefined;
    this.history.destroy();
  }
  /**
   * @private Prepare both native role bindings without default-layout reuse.
   */
  private async _prepare(): Promise<void> {
    const h = this.history;
    const b = this._backend;
    this._check();
    let distantWeather: GPUTextureView | undefined;
    if (this._scene.weatherGpu?.quality === 'realtime') {
      const stride = weatherDistantStride(h.height);
      const width = Math.ceil(h.width / stride);
      const height = Math.ceil(h.height / stride);
      this._segmentTexture = b.createTextureResource({
        label: 'Distant weather depth intervals',
        size: [width, height * WEATHER_RAY_PARTITIONS, 2],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this._segmentColor = b.createTextureView(this._segmentTexture, {
        dimension: '2d',
        baseArrayLayer: 0,
        arrayLayerCount: 1,
      });
      this._segmentDepth = b.createTextureView(this._segmentTexture, {
        dimension: '2d',
        baseArrayLayer: 1,
        arrayLayerCount: 1,
      });
      this._distantComposite = new DistantWeatherComposite(b, {
        shaderId: 'mapzeta/weather/distant-composite',
        label: 'Weather distant depth composition',
        code: distantComposite,
        colorFormat: 'rgba16float',
        secondaryColorFormat: 'rgba16float',
        uniforms: { members: [{ name: 'extent', type: 'vec4<f32>' }] },
        values: { extent: new Float64Array([height, WEATHER_RAY_PARTITIONS, 0, 0]) },
        sourceViews: [this._segmentColor, this._segmentDepth],
      });
      await this._distantComposite.prepare();
      this._check();
      this._distantTexture = b.createTextureResource({
        label: 'Distant weather radiance and opacity-weighted front',
        size: [width, height, 2 * WEATHER_ANGULAR_SIDE ** 2],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      distantWeather = b.createTextureView(this._distantTexture, { dimension: '2d-array' });
      for (let layer = 0; layer < 2 * WEATHER_ANGULAR_SIDE ** 2; layer++) {
        this._distantLayers.push(
          b.createTextureView(this._distantTexture, {
            dimension: '2d',
            baseArrayLayer: layer,
            arrayLayerCount: 1,
          })
        );
      }
      this._distant = await this._scene.prepareView({ ...this.inputs, output: 'layer', sampling: 'distant' });
      this._check();
    }
    // Bayer and repair borrow stable inputs. Repair reads the resolved result only during encoding.
    await waitForRenderPreparations([
      this._scene.prepareView({
        ...this.inputs,
        output: 'layer',
        sampling: 'bayer',
        ...(distantWeather && { distantWeather }),
      }).then((view) => {
        this._view = view;
      }),
      this._scene.prepareView({ ...this.inputs, output: 'layer', sampling: 'repair' }).then((repair) => {
        this._repair = repair;
      }),
    ]);
    this._check();
    const signal =
      this._scene.weatherGpu?.quality === 'realtime'
        ? resolve.replace('return resolveCloudSignal(p).output;', 'return resolveWeatherPixel(p);') +
          '\n' +
          weatherResolve
        : resolve;
    for (let index = 0; index < 2; index++) {
      const prior = h.frames[index]!;
      const role = new CloudResolveRole(b, {
        shaderId:
          this._scene.weatherGpu === undefined ? 'mapzeta/cloud/temporal' : 'mapzeta/weather/temporal',
        label: 'Cloud temporal resolve',
        code: [depth, geometry, variance, statistics, signal].join('\n'),
        colorFormat: h.colorFormat,
        secondaryColorFormat: 'r32float',
        tertiaryColorFormat: 'rg8unorm',
        fourthColorFormat: 'rg32float',
        uniforms: cloudTemporalUniforms,
        values: this.parameters.values,
        sourceViews: [
          h.current.color.view,
          h.current.front.view,
          prior.color.view,
          prior.front.view,
          this.inputs.coverage.view,
          h.current.truncatedLimit.view,
          prior.complete.view,
          prior.moments.view,
        ],
        depthView: this.inputs.depth.view,
        signal: this.inputs.signal,
      });
      this._roles.push(role);
      await role.prepare();
      this._check();
    }
  }
  /**
   * @private Awaited preparation can cross cancellation or parent retirement.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed) {
      throw new Error('Cloud temporal owner retired during preparation.');
    }
    if (this.inputs.signal?.aborted) {
      throw this.inputs.signal.reason;
    }
  }
}
