import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { GlobeLightingUniforms } from '../../../src/render/features/environment/lighting/GlobeLightingUniforms.js';
import type { NaturalLightSnapshot } from '../../../src/render/features/environment/lighting/NaturalLightingState.js';
import type {
  AtmosphereViewRenderer,
  AtmosphereViewFrame,
} from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import original from '../../../artifacts/migration/globeLighting/reference/originalLighting.wgsl';
import originalAtmosphere from '../../../artifacts/migration/globeLighting/reference/originalLightingAtmosphere.wgsl';
import candidate from '../../../src/render/features/environment/lighting/shaders/globeLighting.wgsl';
import candidateAtmosphere from '../../../src/render/features/environment/lighting/shaders/globeLightingAtmosphere.wgsl';

interface Variant {
  readonly owner: GlobeLightingUniforms;
  readonly product: GPURenderPipeline;
  readonly reference: GPURenderPipeline;
  readonly referenceGroups: readonly GPUBindGroup[];
  readonly outputs: readonly GPUTexture[];
  readonly views: readonly GPUTextureView[];
  readonly readbacks: readonly GPUBuffer[];
  readonly offsets: number[];
}
const lights: readonly NaturalLightSnapshot[] = [
  {
    revision: 101,
    solar: true,
    direction: [1, 0, 0],
    illuminanceLux: 100000,
    color: [1, 0.8, 0.6],
    moonDirection: [0, 1, 0],
    moonPosition: [0, 384400000, 0],
    moonIlluminanceLux: 50000,
    moonColor: [0.5, 0.7, 1],
  },
  {
    revision: 102,
    solar: false,
    direction: [-1, 0, 0],
    illuminanceLux: 80000,
    color: [0.2, 0.7, 1],
    moonDirection: [1, -1, 0],
    moonPosition: [10000000, -10000000, 0],
    moonIlluminanceLux: 100000,
    moonColor: [1, 0.3, 0.5],
  },
];
const entry = `
@vertex fn vertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {
  let vertices=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(vertices[index],0,1);
}
@fragment fn fragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let normals=array<vec3f,8>(vec3f(1,0,0),vec3f(-1,0,0),vec3f(0,1,0),vec3f(0,-1,0),vec3f(0,0,1),vec3f(0,0,-1),vec3f(.6,.8,0),vec3f(.6,-.8,0));
  let normal=normals[u32(pixel.x)];let point=normal*6378137.0;
  return applyNaturalLighting(vec4f(.18,.4,.7,.6),normal,point CALL_RELATIVE);
}`;

/** Native independent original WGSL/UBO oracle; only the candidate uses actual product packing/history.
 * Real T is borrowed from the Scene's retained completed medium; analytic normal/position inputs are explicit test data.
 */
export class GlobeLightingReference {
  private readonly _variants: Variant[] = [];
  private readonly _textures: GPUTexture[] = [];
  private readonly _buffers: GPUBuffer[] = [];
  private _empty: GPUBindGroup | undefined;
  /**
   * @private Borrow the existing sole Backend and actual atmosphere owner; no frame driver or submission is created.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _view: AtmosphereViewRenderer
  ) {}
  /** Prepare both original80/128-byte ABIs and independent same-frame A/B/A targets.
   * @param backend Actual Scene GPU owner.
   * @param view Actual ready Scene View,owning the borrowed T and stable parameter values.
   * @returns Complete fixture,without submitting or modifying ordinary light/camera/configuration.
   * @throws Native preparation failure,after partial owner cleanup.
   */
  static async create(backend: WebGPUBackend, view: AtmosphereViewRenderer): Promise<GlobeLightingReference> {
    const fixture = new GlobeLightingReference(backend, view);
    try {
      await fixture._prepare(false);
      await fixture._prepare(true);
      return fixture;
    } catch (error) {
      fixture.destroy();
      throw error;
    }
  }
  /** Encode candidate and frozen original with identical analytic inputs and actual same-frame T.
   * @param encoder Sole original Scene encoder,before its ordinary submit.
   * @returns No value; all candidate readers retire before submit to exercise transaction-safe storage.
   */
  encode(encoder: GPUCommandEncoder): void {
    for (const variant of this._variants) {
      const frame = variant.owner.atmosphere ? this._view.currentFrame! : undefined;
      for (let output = 0; output < 2; output++) {
        const pass = encoder.beginRenderPass({
          label: 'Original Globe lighting reference',
          colorAttachments: [{ view: variant.views[output]!, loadOp: 'clear', storeOp: 'store' }],
        });
        try {
          pass.setPipeline(output === 0 ? variant.product : variant.reference);
          if (output === 0) {
            pass.setBindGroup(0, this._empty!);
          }
          for (let row = 0; row < 3; row++) {
            const index = row === 1 ? 1 : 0;
            pass.setScissorRect(0, row, 8, 1);
            if (output === 0) {
              variant.owner.configurePreExposure(index === 0 ? 2 : 0.5);
              const command = variant.owner.capture(lights[index]!, frame);
              variant.offsets.push(command.dynamicOffsets[0]!);
              pass.setBindGroup(1, command.record.bindGroup!, command.dynamicOffsets);
            } else {
              pass.setBindGroup(0, variant.referenceGroups[index]!);
            }
            pass.draw(3);
          }
        } finally {
          pass.end();
        }
        encoder.copyTextureToBuffer(
          { texture: variant.outputs[output]! },
          { buffer: variant.readbacks[output]!, bytesPerRow: 256 },
          { width: 8, height: 3 }
        );
      }
      variant.owner.destroy();
    }
  }
  /** Compare all original IEEE f32 words,alpha and A/B/A restoration after the actual submit.
   * @returns Type/ABI,exact pixel counts and original distinct-address evidence.
   * @throws Any bit mismatch,overwritten A/B/A value or native map failure.
   */
  async read() {
    const results = [];
    for (const variant of this._variants) {
      const images: Uint32Array[] = [];
      for (const buffer of variant.readbacks) {
        await buffer.mapAsync(GPUMapMode.READ);
        try {
          const mapped = new Uint32Array(buffer.getMappedRange());
          const packed = new Uint32Array(96);
          for (let row = 0; row < 3; row++) {
            packed.set(mapped.subarray(row * 64, row * 64 + 32), row * 32);
          }
          images.push(packed);
        } finally {
          buffer.unmap();
        }
      }
      for (let word = 0; word < 96; word++) {
        if (images[0]![word] !== images[1]![word]) {
          throw new Error(
            'Original lighting f32 mismatch,atmosphere=' +
              variant.owner.atmosphere +
              ',word=' +
              word +
              ': ' +
              images[0]![word] +
              ' vs ' +
              images[1]![word]
          );
        }
      }
      let different = 0;
      let nonzero = 0;
      for (let word = 0; word < 32; word++) {
        if (images[0]![word] !== images[0]![word + 64]) {
          throw new Error('Same-frame lighting A/B/A overwrote original A.');
        }
        if (images[0]![word] !== images[0]![word + 32]) {
          different++;
        }
        if (word % 4 !== 3 && images[0]![word] !== 0) {
          nonzero++;
        }
      }
      if (different === 0 || nonzero === 0) {
        throw new Error('Degenerate lighting reference fixture.');
      }
      if (variant.offsets[0] === variant.offsets[1] || variant.offsets[0] !== variant.offsets[2]) {
        throw new Error('Lighting A/B/A did not retain distinct and reusable addresses.');
      }
      results.push({
        atmosphere: variant.owner.atmosphere,
        blockBytes: variant.owner.atmosphere ? 128 : 80,
        f32Words: 96,
        bitIdentical: true,
        offsets: variant.offsets,
        nonzero,
        different,
        retiredBeforeSubmit: true,
      });
    }
    return results;
  }
  /**
   * @returns No value; actual test-owned readers/storage retire,while Scene View/T/Backend stay borrowed.
   */
  destroy(): void {
    for (const variant of this._variants) {
      variant.owner.destroy();
    }
    this._variants.length = 0;
    for (const texture of this._textures) {
      this._backend.releaseTextureResource(texture);
    }
    this._textures.length = 0;
    for (const buffer of this._buffers) {
      this._backend.releaseBufferResource(buffer);
    }
    this._buffers.length = 0;
    this._empty = undefined;
  }
  /**
   * @private Prepare independent original native layouts,raw f32 UBOs and tiny readbacks outside frame execution.
   */
  private async _prepare(atmosphere: boolean): Promise<void> {
    const backend = this._backend;
    const device = backend.device;
    const size = atmosphere ? 128 : 80;
    const owner = await GlobeLightingUniforms.create(backend, {
      radii: [6378137, 6378137, 6356752.314245179],
      preExposure: 2,
      ...(atmosphere ? { transmittance: this._view.transmittance.view } : {}),
    });
    try {
      const empty = device.createBindGroupLayout({ entries: [] });
      this._empty ??= device.createBindGroup({ layout: empty, entries: [] });
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: 3, buffer: { type: 'uniform', minBindingSize: size } },
      ];
      if (atmosphere) {
        entries.push({ binding: 1, visibility: 2, texture: { sampleType: 'unfilterable-float' } });
      }
      const referenceLayout = device.createBindGroupLayout({ entries });
      const tail = entry.replace(' CALL_RELATIVE', atmosphere ? ',point-vec3f(16378137.0,0,0)' : '');
      const productModule = device.createShaderModule({
        code: (atmosphere ? candidateAtmosphere : candidate) + tail,
      });
      const referenceModule = device.createShaderModule({
        code: (atmosphere ? originalAtmosphere : original) + tail,
      });
      const product = await backend.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [empty, owner.layout.layout] }),
        vertex: { module: productModule, entryPoint: 'vertexMain' },
        fragment: {
          module: productModule,
          entryPoint: 'fragmentMain',
          targets: [{ format: 'rgba32float' }],
        },
      });
      const reference = await backend.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [referenceLayout] }),
        vertex: { module: referenceModule, entryPoint: 'vertexMain' },
        fragment: {
          module: referenceModule,
          entryPoint: 'fragmentMain',
          targets: [{ format: 'rgba32float' }],
        },
      });
      const referenceGroups = [];
      for (let index = 0; index < 2; index++) {
        const light = lights[index]!;
        const v = this._view.parameterValues;
        const values = new Float32Array([
          ...light.direction,
          light.illuminanceLux,
          ...light.color,
          0,
          ...light.moonPosition,
          light.moonIlluminanceLux,
          ...light.moonColor,
          0,
          1 / 6378137 ** 2,
          1 / 6378137 ** 2,
          1 / 6356752.314245179 ** 2,
          index === 0 ? 2 : 0.5,
          ...(atmosphere
            ? [...v.observer, v.mapScale[0]!, v.mapScale[1]!, v.mapScale[2]!, light.solar ? 1 : 0, ...v.radii]
            : []),
        ]);
        const buffer = backend.createBufferResource({
          size,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this._buffers.push(buffer);
        device.queue.writeBuffer(buffer, 0, values);
        const bindings: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer, size } }];
        if (atmosphere) {
          bindings.push({ binding: 1, resource: this._view.transmittance.view });
        }
        referenceGroups.push(device.createBindGroup({ layout: referenceLayout, entries: bindings }));
      }
      const outputs = [];
      const views = [];
      const readbacks = [];
      for (let output = 0; output < 2; output++) {
        const texture = backend.createTextureResource({
          size: [8, 3],
          format: 'rgba32float',
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        this._textures.push(texture);
        outputs.push(texture);
        views.push(backend.createTextureView(texture));
        const buffer = backend.createBufferResource({
          size: 768,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        this._buffers.push(buffer);
        readbacks.push(buffer);
      }
      this._variants.push({
        owner,
        product,
        reference,
        referenceGroups,
        outputs,
        views,
        readbacks,
        offsets: [],
      });
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
}
