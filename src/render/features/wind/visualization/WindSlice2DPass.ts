/**
 * Independent 2D diagnostic wind slice renderer (`WindSlice2DPass`).
 *
 * Hard architecture invariants:
 * - Zero edits to scene opaque / GBuffer / cloud pipelines.
 * - Independent `@group(1)` consumer of `SceneWindHub` (0 Storage Buffers, 4 frozen bindings).
 * - Reverse-Z depth-tested (`greater-equal`, `depthWriteEnabled: false`) translucent overlay.
 * - Single CPU Float64->Float32 Hub-ENU relative viewProjection matrix; zero per-frame heap allocations.
 */

import type {
  NormalizedWindVisualizationConfig,
  Vec3Tuple,
} from '../../../../shared/wind/WindFieldProtocol.js';
import type { WindTangentBasis } from '../../../../shared/wind/WindMath.js';
import sceneWindSampleWgsl from '../../../gpu/shaderLibrary/sceneWindSample.wgsl';
import type { SceneWindGpuBackend, SceneWindHub } from '../SceneWindHub.js';
import windSlice2DBodyWgsl from './shaders/windSlice2D.wgsl';

const SLICE_UNIFORM_BYTES = 128; // mat4x4f (64B) + 4 x vec4f (64B)
const CONSUMER_ID = 'WindSlice2DPass';

/** Full assembled WGSL source for native compilation & testing. */
export const WIND_SLICE_2D_WGSL = `${sceneWindSampleWgsl}\n${windSlice2DBodyWgsl}`;

export interface WindSliceRenderInput {
  /** Column-major 4x4 ViewProjection matrix transforming Hub-ENU local positions (m) into Reverse-Z clip space. */
  readonly viewProjEnuColMajor: Float32Array | readonly number[];
  readonly colorFormat: GPUTextureFormat;
  readonly depthFormat?: GPUTextureFormat | undefined;
  readonly sliceHalfExtentU?: number | undefined;
  readonly sliceHalfExtentV?: number | undefined;
  readonly arrowCellSizeM?: number | undefined;
  readonly showArrows?: boolean | undefined;
}

/**
 * Compute column-major 4x4 `viewProjEnu` transforming Hub ENU local coordinates to clip space
 * from a standard Float64 ECEF `viewProj` matrix (column-major) and Hub `anchorEcef` + `basis`,
 * eliminating 6.37e6m ECEF cancellation on CPU in Float64 before uploading Float32 to GPU.
 */
export function buildHubEnuViewProjection(
  viewProjEcefColMajor: readonly number[] | Float64Array,
  anchorEcef: Vec3Tuple,
  basis: WindTangentBasis,
  outColMajor: Float32Array
): void {
  // Model matrix M maps Hub ENU (e, n, u, 1) -> ECEF:
  // col0 = (east, 0), col1 = (north, 0), col2 = (up, 0), col3 = (anchor, 1)
  const cols: readonly [number, number, number, number][] = [
    [basis.east[0], basis.east[1], basis.east[2], 0],
    [basis.north[0], basis.north[1], basis.north[2], 0],
    [basis.up[0], basis.up[1], basis.up[2], 0],
    [anchorEcef[0], anchorEcef[1], anchorEcef[2], 1],
  ];
  for (let c = 0; c < 4; c++) {
    const v = cols[c]!;
    for (let r = 0; r < 4; r++) {
      outColMajor[c * 4 + r] =
        viewProjEcefColMajor[0 * 4 + r]! * v[0] +
        viewProjEcefColMajor[1 * 4 + r]! * v[1] +
        viewProjEcefColMajor[2 * 4 + r]! * v[2] +
        viewProjEcefColMajor[3 * 4 + r]! * v[3];
    }
  }
}

/**
 * Compute column-major 4x4 `viewProjEnu` from MapZeta's camera-relative `relativeViewProjection`
 * by subtracting `cameraPosEcef` from `anchorEcef` in Float64 first (sub-millimeter zero-jitter ECEF precision).
 */
export function buildHubEnuRelativeViewProjection(
  relativeViewProjColMajor: readonly number[] | Float64Array,
  cameraPosEcef: { readonly x: number; readonly y: number; readonly z: number },
  anchorEcef: Vec3Tuple,
  basis: WindTangentBasis,
  outColMajor: Float32Array
): void {
  const dx = anchorEcef[0] - cameraPosEcef.x;
  const dy = anchorEcef[1] - cameraPosEcef.y;
  const dz = anchorEcef[2] - cameraPosEcef.z;
  const cols: readonly [number, number, number, number][] = [
    [basis.east[0], basis.east[1], basis.east[2], 0],
    [basis.north[0], basis.north[1], basis.north[2], 0],
    [basis.up[0], basis.up[1], basis.up[2], 0],
    [dx, dy, dz, 1],
  ];
  for (let c = 0; c < 4; c++) {
    const v = cols[c]!;
    for (let r = 0; r < 4; r++) {
      outColMajor[c * 4 + r] =
        relativeViewProjColMajor[0 * 4 + r]! * v[0] +
        relativeViewProjColMajor[1 * 4 + r]! * v[1] +
        relativeViewProjColMajor[2 * 4 + r]! * v[2] +
        relativeViewProjColMajor[3 * 4 + r]! * v[3];
    }
  }
}

/**
 * Translucent Reverse-Z 2D slice pass visualizing wind magnitude heatmap, directional arrows, and solid masks.
 */
export class WindSlice2DPass {
  private readonly _backend: SceneWindGpuBackend;
  private readonly _hub: SceneWindHub;
  private _destroyed = false;

  private _module: GPUShaderModule | undefined;
  private _sliceBgl: GPUBindGroupLayout | undefined;
  private _sliceUbo: GPUBuffer | undefined;
  private _sliceBg: GPUBindGroup | undefined;
  private readonly _pipelines = new Map<string, GPURenderPipeline>();
  private readonly _compiling = new Map<string, Promise<GPURenderPipeline>>();

  private readonly _uniformRaw = new ArrayBuffer(SLICE_UNIFORM_BYTES);
  private readonly _uniformF32 = new Float32Array(this._uniformRaw);

  constructor(backend: SceneWindGpuBackend, hub: SceneWindHub) {
    this._backend = backend;
    this._hub = hub;
  }

  get destroyed(): boolean {
    return this._destroyed;
  }

  /** Asynchronously prepare the shader module, uniform buffer, and render pipeline for a target format pair. */
  async prepare(
    colorFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat | undefined = 'depth32float'
  ): Promise<void> {
    if (this._destroyed) {
      return;
    }
    await this._getOrCreatePipeline(colorFormat, depthFormat);
  }

  /**
   * Encode the 2D diagnostic wind slice into an active render pass (or create one if caller supplies targets).
   * Returns `true` if a draw call was emitted; `false` when disabled or pipeline is still warming up.
   */
  encodeIntoPass(
    pass: GPURenderPassEncoder,
    vis: NormalizedWindVisualizationConfig,
    input: WindSliceRenderInput
  ): boolean {
    if (this._destroyed || !vis.sliceEnabled || !this._hub.configuration.enabled) {
      return false;
    }
    const key = `${input.colorFormat}|${input.depthFormat ?? 'none'}`;
    const pipeline = this._pipelines.get(key);
    if (pipeline === undefined) {
      void this._getOrCreatePipeline(input.colorFormat, input.depthFormat);
      return false;
    }

    const domainExt = this._hub.configuration.domainExtentM;
    const groundOff = this._hub.configuration.groundOffsetM;
    const halfU = input.sliceHalfExtentU ?? Math.max(256, 0.5 * domainExt[0]);
    const halfV = input.sliceHalfExtentV ?? Math.max(256, 0.5 * domainExt[1]);

    // Write 128B WindSliceParams without heap allocation
    for (let i = 0; i < 16; i++) {
      this._uniformF32[i] = input.viewProjEnuColMajor[i] ?? 0;
    }

    if (vis.sliceAxis === 'xy') {
      // Horizontal slice at Z = groundOffset + sliceOffsetM
      this._uniformF32[16] = 0;
      this._uniformF32[17] = 0;
      this._uniformF32[18] = groundOff + vis.sliceOffsetM;
      this._uniformF32[19] = vis.sliceOpacity;

      this._uniformF32[20] = halfU;
      this._uniformF32[21] = 0;
      this._uniformF32[22] = 0;
      this._uniformF32[23] = vis.minSpeedMps;

      this._uniformF32[24] = 0;
      this._uniformF32[25] = halfV;
      this._uniformF32[26] = 0;
      this._uniformF32[27] = vis.maxSpeedMps;
    } else if (vis.sliceAxis === 'xz') {
      // East-Up vertical section at North = sliceOffsetM
      const halfZ = 0.5 * Math.max(256, domainExt[2]);
      this._uniformF32[16] = 0;
      this._uniformF32[17] = vis.sliceOffsetM;
      this._uniformF32[18] = groundOff + halfZ;
      this._uniformF32[19] = vis.sliceOpacity;

      this._uniformF32[20] = halfU;
      this._uniformF32[21] = 0;
      this._uniformF32[22] = 0;
      this._uniformF32[23] = vis.minSpeedMps;

      this._uniformF32[24] = 0;
      this._uniformF32[25] = 0;
      this._uniformF32[26] = halfZ;
      this._uniformF32[27] = vis.maxSpeedMps;
    } else {
      // North-Up vertical section at East = sliceOffsetM
      const halfZ = 0.5 * Math.max(256, domainExt[2]);
      this._uniformF32[16] = vis.sliceOffsetM;
      this._uniformF32[17] = 0;
      this._uniformF32[18] = groundOff + halfZ;
      this._uniformF32[19] = vis.sliceOpacity;

      this._uniformF32[20] = 0;
      this._uniformF32[21] = halfV;
      this._uniformF32[22] = 0;
      this._uniformF32[23] = vis.minSpeedMps;

      this._uniformF32[24] = 0;
      this._uniformF32[25] = 0;
      this._uniformF32[26] = halfZ;
      this._uniformF32[27] = vis.maxSpeedMps;
    }

    this._uniformF32[28] = input.arrowCellSizeM ?? 24.0;
    this._uniformF32[29] = input.showArrows === false ? 0.0 : 1.0;
    this._uniformF32[30] = halfU;
    this._uniformF32[31] = vis.sliceAxis === 'xy' ? halfV : 0.5 * Math.max(256, domainExt[2]);

    this._backend.device.queue.writeBuffer(this._sliceUbo!, 0, this._uniformRaw);
    const windBinding = this._hub.writeConsumerUniform(CONSUMER_ID, 'fragment');

    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this._sliceBg!);
    pass.setBindGroup(1, windBinding.bindGroup);
    pass.draw(6, 1, 0, 0);
    return true;
  }

  /** Release all owned GPU buffers and consumer bindings cleanly. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._hub.releaseConsumerBinding(CONSUMER_ID);
    if (this._sliceUbo !== undefined) {
      this._backend.releaseBufferResource(this._sliceUbo);
      this._sliceUbo = undefined;
    }
    this._sliceBg = undefined;
    this._sliceBgl = undefined;
    this._module = undefined;
    this._pipelines.clear();
    this._compiling.clear();
  }

  private async _getOrCreatePipeline(
    colorFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat | undefined
  ): Promise<GPURenderPipeline> {
    const key = `${colorFormat}|${depthFormat ?? 'none'}`;
    const cached = this._pipelines.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const existing = this._compiling.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const promise = (async (): Promise<GPURenderPipeline> => {
      const device = this._backend.device;
      if (this._module === undefined) {
        const mod = device.createShaderModule({
          label: 'WindSlice2DPass.shader',
          code: WIND_SLICE_2D_WGSL,
        });
        if (typeof mod.getCompilationInfo === 'function') {
          const info = await mod.getCompilationInfo();
          const err = info.messages.find((m) => m.type === 'error');
          if (err !== undefined) {
            throw new Error(`WindSlice2DPass WGSL error: ${err.message}`);
          }
        }
        if (this._destroyed) {
          throw new Error('WindSlice2DPass destroyed during preparation.');
        }
        this._module = mod;
      }

      if (this._sliceBgl === undefined) {
        this._sliceBgl = device.createBindGroupLayout({
          label: 'WindSlice2DPass.bgl0',
          entries: [
            {
              binding: 0,
              visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
              buffer: { type: 'uniform', minBindingSize: SLICE_UNIFORM_BYTES },
            },
          ],
        });
        this._sliceUbo = this._backend.createBufferResource({
          label: 'WindSlice2DPass.ubo',
          size: SLICE_UNIFORM_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this._sliceBg = device.createBindGroup({
          label: 'WindSlice2DPass.bg0',
          layout: this._sliceBgl,
          entries: [{ binding: 0, resource: { buffer: this._sliceUbo } }],
        });
      }

      const windBgl = this._hub.getBindGroupLayout('fragment');
      const layout = device.createPipelineLayout({
        label: 'WindSlice2DPass.pl',
        bindGroupLayouts: [this._sliceBgl, windBgl],
      });

      const pipeline = await device.createRenderPipelineAsync({
        label: `WindSlice2DPass.pipeline.${key}`,
        layout,
        vertex: {
          module: this._module,
          entryPoint: 'vsWindSlice',
        },
        fragment: {
          module: this._module,
          entryPoint: 'fsWindSlice',
          targets: [
            {
              format: colorFormat,
              blend: {
                color: {
                  srcFactor: 'src-alpha',
                  dstFactor: 'one-minus-src-alpha',
                  operation: 'add',
                },
                alpha: {
                  srcFactor: 'one',
                  dstFactor: 'one-minus-src-alpha',
                  operation: 'add',
                },
              },
            },
          ],
        },
        primitive: {
          topology: 'triangle-list',
          cullMode: 'none',
        },
        ...(depthFormat === undefined
          ? {}
          : {
              depthStencil: {
                format: depthFormat,
                depthWriteEnabled: false,
                depthCompare: 'greater-equal',
              },
            }),
      });
      if (!this._destroyed) {
        this._pipelines.set(key, pipeline);
      }
      return pipeline;
    })().finally(() => {
      this._compiling.delete(key);
    });

    this._compiling.set(key, promise);
    return promise;
  }
}
