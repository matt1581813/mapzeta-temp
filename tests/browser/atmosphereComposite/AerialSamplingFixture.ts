// Original controlled AP sampler hardware fixture, adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { UniformPageSet, UniformPageSlot } from '../../../src/render/gpu/UniformPageSet.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../src/render/gpu/shaders/BindGroupCache.js';
import { vectorMembers } from '../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js';
import type { AtmosphereUniformValues } from '../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js';
import geometry from '../../../src/render/features/environment/atmosphere/shaders/atmosphereViewGeometry.wgsl';
import { withAtmosphereViewGeometry } from '../../../src/render/features/environment/atmosphere/AtmosphereShaderSource.js';
import compositeTemplate from '../../../src/render/features/postProcess/hdr/shaders/atmosphereCompositeHorizon.wgsl';

/** Original analytic inputs; the independent Node module supplies both fields and expectations. */
export interface AerialSamplingInputs {
  readonly size: readonly number[];
  readonly fineSize: readonly number[];
  readonly queries: readonly (readonly number[])[];
  readonly scenarios: readonly {
    readonly values: AtmosphereUniformValues;
    readonly data: readonly number[];
  }[];
  readonly filteredData: readonly number[];
  readonly fineData: readonly number[];
}
interface Command {
  readonly slot: UniformPageSlot;
  readonly bytes: Uint8Array;
  readonly group: BindGroupRecord;
  readonly output: GPUTexture;
}

/** Test-only compute consumer of the exact product sampler. It never owns a device, frame driver or submit. */
export class AerialSamplingFixture {
  private readonly _textures: GPUTexture[] = [];
  private readonly _groups: BindGroupRecord[] = [];
  private readonly _commands: Command[] = [];
  private _pages: UniformPageSet | undefined;
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _sampler: GPUSampler | undefined;
  private _empty: GPUBindGroup | undefined;
  private _readback: GPUBuffer | undefined;
  private readonly _stride = 1024;
  private readonly _scenarioBytes = this._stride * 4;
  /**
   * @private Bind the controlled inputs to the existing production GPU owner.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _inputs: AerialSamplingInputs
  ) {}
  /** Prepare original full/half-float fields and one retained pipeline outside the Scene frame.
   * @param backend Actual ordinary Scene Backend.
   * @param inputs Frozen 12 scenarios and 60 query coordinates from the original independent reference.
   * @returns Prepared fixture, ready for exactly one original frame's encoder.
   * @throws Error for native preparation failure; partial resources are retired.
   */
  static async create(backend: WebGPUBackend, inputs: AerialSamplingInputs): Promise<AerialSamplingFixture> {
    const fixture = new AerialSamplingFixture(backend, inputs);
    try {
      await fixture._prepare();
      return fixture;
    } catch (error) {
      fixture.destroy();
      throw error;
    }
  }
  /** Encode every original query and copy its four output rows in the actual Scene encoder.
   * @param encoder Current ordinary frame's command encoder.
   * @returns No value; Backend remains the only submit owner.
   */
  encode(encoder: GPUCommandEncoder): void {
    for (const command of this._commands) {
      this._pages!.write(command.slot, command.bytes);
      this._pages!.markUsed(command.slot);
    }
    const pass = encoder.beginComputePass({
      label: 'Original analytic AP sampler: 12 scenarios / 60 queries',
    });
    pass.setPipeline(this._pipeline!.pipeline!);
    pass.setBindGroup(0, this._empty!);
    pass.setBindGroup(3, this._empty!);
    for (const command of this._commands) {
      pass.setBindGroup(1, command.slot.bindGroup!, [command.slot.offset]);
      pass.setBindGroup(2, command.group.bindGroup!);
      pass.dispatchWorkgroups(this._inputs.queries.length);
    }
    pass.end();
    for (let index = 0; index < this._commands.length; index++) {
      encoder.copyTextureToBuffer(
        { texture: this._commands[index]!.output },
        { buffer: this._readback!, offset: index * this._scenarioBytes, bytesPerRow: this._stride },
        { width: this._inputs.queries.length, height: 4 }
      );
    }
  }
  /** Map only the diagnostic copy, with no queue-idle wait or additional GPU submission.
   * @returns Four contiguous RGBA32 rows per original scenario, excluding copy padding.
   * @throws Error for actual mapping failure.
   */
  async read(): Promise<number[][]> {
    await this._readback!.mapAsync(GPUMapMode.READ);
    try {
      const data = new Float32Array(this._readback!.getMappedRange());
      const outputs: number[][] = [];
      for (let index = 0; index < this._commands.length; index++) {
        const output: number[] = [];
        for (let row = 0; row < 4; row++) {
          output.push(
            ...data.subarray(
              (index * this._scenarioBytes + row * this._stride) / 4,
              (index * this._scenarioBytes + row * this._stride) / 4 + this._inputs.queries.length * 4
            )
          );
        }
        outputs.push(output);
      }
      return outputs;
    } finally {
      this._readback!.unmap();
    }
  }
  /**
   * @returns No value; release only fixture-owned resources after the original transaction settles.
   */
  destroy(): void {
    for (const group of this._groups) {
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    this._groups.length = 0;
    this._commands.length = 0;
    for (const texture of this._textures) {
      this._backend.releaseTextureResource(texture);
    }
    this._textures.length = 0;
    if (this._sampler !== undefined) {
      this._backend.releaseSamplerResource(this._sampler);
      this._sampler = undefined;
    }
    if (this._readback !== undefined) {
      this._backend.releaseBufferResource(this._readback);
      this._readback = undefined;
    }
    if (this._pages !== undefined) {
      this._backend.releaseUniformPageSet(this._pages);
      this._pages = undefined;
    }
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    if (this._module !== undefined) {
      this._backend.shaderCompiler.release(this._module);
      this._module = undefined;
    }
    this._empty = undefined;
  }
  /**
   * @private Preserve the original query shader; only imports and native preparation adapters differ.
   */
  private async _prepare(): Promise<void> {
    const backend = this._backend;
    const inputs = this._inputs;
    const composite = withAtmosphereViewGeometry(compositeTemplate);
    const samplerStart = composite.indexOf('fn atm_horizonInfo');
    const samplerEnd = composite.indexOf('fn atm_inverseReinhard');
    const resolvedStart = composite.indexOf('fn atm_aerialResolved');
    const resolvedEnd = composite.indexOf('@fragment fn displayFragmentMain');
    if (samplerStart < 0 || samplerEnd < samplerStart || resolvedStart < 0 || resolvedEnd < resolvedStart) {
      throw new Error('Production AP sampler extraction failed.');
    }
    const queries = inputs.queries
      .map(
        (query) =>
          'vec3f(' +
          query.map((value) => (Number.isInteger(value) ? value + '.0' : String(value))).join(',') +
          ')'
      )
      .join(',');
    const code =
      withAtmosphereViewGeometry(geometry) +
      `
@group(2) @binding(0) var floatTexture:texture_3d<f32>;
@group(2) @binding(1) var outputTexture:texture_storage_2d<rgba32float,write>;
@group(2) @binding(2) var aerialTexture:texture_3d<f32>;
@group(2) @binding(3) var aerialSampler:sampler;
@group(2) @binding(4) var horizonTexture:texture_3d<f32>;
${composite.slice(samplerStart, samplerEnd)}
${composite.slice(resolvedStart, resolvedEnd)}
fn atm_floatColumn(xy:vec2i,viewDistance:f32)->vec4f {
  let size=vec3i(textureDimensions(floatTexture));let ray=atm_pixelRay(vec2f(xy)/vec2f(size.xy-vec2i(1)));
  let z=atm_aerialDepthCoordinate(ray,size,viewDistance);let a=i32(floor(z));let b=min(a+1,size.z-1);
  return mix(textureLoad(floatTexture,vec3i(xy,a),0),textureLoad(floatTexture,vec3i(xy,b),0),fract(z));
}
fn atm_floatSample(uv:vec2f,viewDistance:f32)->vec4f {
  let size=vec3i(textureDimensions(floatTexture));let xy=uv*vec2f(size.xy-vec2i(1));let a=vec2i(floor(xy));let b=min(a+vec2i(1),size.xy-vec2i(1));let f=fract(xy);
  return mix(mix(atm_floatColumn(a,viewDistance),atm_floatColumn(vec2i(b.x,a.y),viewDistance),f.x),mix(atm_floatColumn(vec2i(a.x,b.y),viewDistance),atm_floatColumn(b,viewDistance),f.x),f.y);
}
const queries=array<vec3f,${inputs.queries.length}>(${queries});
@compute @workgroup_size(1,1,1) fn atmosphereComputeMain(@builtin(global_invocation_id) id:vec3u) {
  let query=queries[id.x];textureStore(outputTexture,vec2i(i32(id.x),0),atm_floatSample(query.xy,query.z));
  textureStore(outputTexture,vec2i(i32(id.x),1),atm_aerialSample(query.xy,query.z));
  textureStore(outputTexture,vec2i(i32(id.x),2),atm_aerialResolved(query.xy,query.z));
  let info=atm_horizonInfo(query.x);textureStore(outputTexture,vec2i(i32(id.x),3),vec4f(info,atm_horizonWeight(query.xy),1.0));
}`;
    const source = await createShaderSource({
      id: 'mapzeta/test/analyticAerialSampling',
      stage: 'compute',
      code,
      entryPoints: ['atmosphereComputeMain'],
    });
    this._module = await backend.shaderCompiler.acquireModule({ source });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
        },
      ],
    });
    const material = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float', viewDimension: '3d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
      ],
    });
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, empty]);
    this._pipeline = await backend.pipelineCompiler.acquireCompute({
      layout,
      compute: { module: this._module, entryPoint: 'atmosphereComputeMain' },
    });
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: 512,
      pageSlots: 16,
      label: 'Original AP sampler test parameters',
    });
    this._readback = backend.createBufferResource({
      size: this._scenarioBytes * inputs.scenarios.length,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    this._sampler = backend.createSamplerResource({ minFilter: 'linear', magFilter: 'linear' });
    const packer = new UniformPacker({
      members: [
        ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
        { name: 'inverseProjection', type: 'mat4x4<f32>' },
        { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
      ],
    });
    for (const scenario of inputs.scenarios) {
      const floatView = this._field(inputs.size, 'rgba32float', new Float32Array(scenario.data));
      const filteredView = this._field(inputs.size, 'rgba16float', new Uint16Array(inputs.filteredData));
      const fineView = this._field(inputs.fineSize, 'rgba16float', new Uint16Array(inputs.fineData));
      const output = backend.createTextureResource({
        size: [inputs.queries.length, 4],
        format: 'rgba32float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      this._textures.push(output);
      const outputView = backend.createTextureView(output);
      const group = await backend.bindGroups.getOrCreate({
        layout: material,
        bindings: [
          { binding: 0, resource: backend.resources.get(floatView) },
          { binding: 1, resource: backend.resources.get(outputView) },
          { binding: 2, resource: backend.resources.get(filteredView) },
          { binding: 3, resource: backend.resources.get(this._sampler) },
          { binding: 4, resource: backend.resources.get(fineView) },
        ],
      });
      this._groups.push(group);
      const slot = this._pages.allocate();
      const bytes = new Uint8Array(512);
      packer.pack(scenario.values, bytes);
      this._commands.push({ slot, bytes, group, output });
    }
  }
  /**
   * @private Upload exact original field data at preparation; no encoder or submission is created here.
   */
  private _field(
    size: readonly number[],
    format: 'rgba32float' | 'rgba16float',
    data: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>
  ): GPUTextureView {
    const extent = { width: size[0]!, height: size[1]!, depthOrArrayLayers: size[2]! };
    const texture = this._backend.createTextureResource({
      size: extent,
      dimension: '3d',
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this._textures.push(texture);
    const view = this._backend.createTextureView(texture, { dimension: '3d' });
    this._backend.device.queue.writeTexture(
      { texture },
      data,
      { bytesPerRow: size[0]! * (format === 'rgba32float' ? 16 : 8), rowsPerImage: size[1]! },
      extent
    );
    return view;
  }
}
