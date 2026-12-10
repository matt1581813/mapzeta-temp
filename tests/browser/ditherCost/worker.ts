import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { PostProcessColorPass } from '../../../src/render/features/postProcess/PostProcessColorPass.js';
import { UnrealSdrOutputPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrOutputPass.js';
import { UnrealSdrLutPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrLutPass.js';
import { UnrealSdrSettings } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrSettings.js';
import { createBlueNoiseTexture } from '../../../src/render/features/postProcess/dither/BlueNoiseDither.js';
import baseline from './baselineOutput.wgsl';
const scope = self as unknown as DedicatedWorkerGlobalScope;

/** Frozen full old output shader, using the production preparation/encoding implementation. */
class BaselinePass extends PostProcessColorPass {
  private _initial = true;
  /**
   * @param backend Actual sole native owner.
   * @param source FP16 radiance fixture.
   * @param lut Actual product RGB10A2 LUT.
   * @param disabled Only remove the noise expression for the no-dither control.
   */
  constructor(backend: WebGPUBackend, source: GPUTextureView, lut: GPUTextureView, disabled: boolean) {
    const expression = 'let noise=fract(52.9829189*fract(dot(pixel.xy,vec2f(.06711056,.00583715))))-.5;';
    if (!baseline.includes(expression)) {
      throw new Error('Frozen baseline noise expression changed');
    }
    super(backend, {
      shaderId: 'ditherCost/' + (disabled ? 'none' : 'ign'),
      label: 'Frozen full UE display',
      code: disabled ? baseline.replace(expression, 'let noise=0.0;') : baseline,
      colorFormat: backend.format,
      uniforms: { members: [{ name: 'exposure', type: 'vec4<f32>' }] },
      values: { exposure: [1, 0, 0, 0] },
      sourceViews: [source, lut],
    });
  }
  /**
   * @param encoder Actual frame encoder.
   * @param output Distinct native target.
   * @returns No value; retain the fixed uniform slot.
   */
  encode(encoder: GPUCommandEncoder, output: GPUTextureView): void {
    this.encodePrepared(encoder, output, this._initial);
    this._initial = false;
  }
}

/** Measure the full old/product shaders on the same real Backend, input and product LUT.
 * @param canvas Transferred full-resolution output canvas.
 * @param width Actual physical display width.
 * @param height Actual physical display height.
 * @returns Bounded GPU timestamps and explicit final owner counts; this is an isolated cost fixture, not presented Scene FPS.
 * @throws Unsupported native timing or a real GPU/preparation/cleanup error.
 */
async function _run(canvas: OffscreenCanvas, width: number, height: number) {
  const nativeRequest = GPUAdapter.prototype.requestDevice;
  // Test-only feature admission, restored before any frame; production Backend is unchanged.
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    return nativeRequest.call(this, { ...descriptor, requiredFeatures: ['timestamp-query'] });
  };
  let backend: WebGPUBackend;
  try {
    backend = await WebGPUBackend.create(
      canvas,
      { width, height, clearColor: [0, 0, 0, 1] },
      { r: 0, g: 0, b: 0, a: 1 }
    );
  } finally {
    GPUAdapter.prototype.requestDevice = nativeRequest;
  }
  const device = backend.device;
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  const source = new SceneColorTarget(backend);
  const target = new SceneColorTarget(backend);
  const lut = new UnrealSdrLutPass(backend);
  const passes: Record<string, BaselinePass | UnrealSdrOutputPass> = {};
  let noise: GPUTexture | undefined;
  let query: GPUQuerySet | undefined;
  let resolveBuffer: GPUBuffer | undefined;
  let readback: GPUBuffer | undefined;
  try {
    source.publish(source.prepare({ width, height, format: 'rgba16float' }));
    target.publish(target.prepare({ width, height, format: backend.format as 'bgra8unorm' | 'rgba8unorm' }));
    await lut.prepare();
    noise = createBlueNoiseTexture(backend);
    passes.none = new BaselinePass(backend, source.snapshot!.view, lut.snapshot!.view, true);
    passes.ign = new BaselinePass(backend, source.snapshot!.view, lut.snapshot!.view, false);
    passes.blueNoise = new UnrealSdrOutputPass(
      backend,
      source.snapshot!,
      lut.snapshot!,
      backend.createTextureView(noise)
    );
    for (const pass of Object.values(passes)) {
      await pass.prepare();
    }
    // Analytic radiance fixture only: timing below still executes the complete production Film/LUT lookup.
    const module = device.createShaderModule({
      code: '@vertex fn vs(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{let p=array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}@fragment fn fs(@builtin(position)p:vec4f)->@location(0)vec4f{let v=fract(p.xy/vec2f(257,191));return vec4f(exp2(vec3f(v.x*12-8,v.y*12-8,(v.x+v.y)*6-8)),1);}',
    });
    const fill = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
    });
    const initial = backend.beginFrame();
    const fillPass = initial.beginRenderPass(source.snapshot!.renderPass);
    fillPass.setPipeline(fill);
    fillPass.draw(3);
    fillPass.end();
    lut.encode(initial, new UnrealSdrSettings().snapshot.parameters);
    backend.endFrame();
    query = device.createQuerySet({ type: 'timestamp', count: 2 });
    resolveBuffer = backend.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    });
    readback = backend.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const count = 200;
    const rounds = 12;
    const result: Record<string, number[]> = { none: [], ign: [], blueNoise: [] };
    let phase = 0;
    /** Time one bounded batch; map only its diagnostic result, never wait for queue idle.
     * @param name Prepared shader factor.
     * @returns Mean GPU milliseconds per complete output pass.
     */
    async function batch(name: string) {
      const encoder = backend.beginFrame();
      const begin = encoder.beginRenderPass.bind(encoder);
      let index = 0;
      // Timestamp injection is test-only and uses the same native command encoder.
      encoder.beginRenderPass = (descriptor) =>
        begin({
          ...descriptor,
          ...(index === 0
            ? { timestampWrites: { querySet: query!, beginningOfPassWriteIndex: 0 } }
            : index === count - 1
              ? { timestampWrites: { querySet: query!, endOfPassWriteIndex: 1 } }
              : {}),
        });
      for (index = 0; index < count; index++) {
        passes[name]!.encode(encoder, target.snapshot!.view, 1, phase);
      }
      encoder.resolveQuerySet(query!, 0, 2, resolveBuffer!, 0);
      encoder.copyBufferToBuffer(resolveBuffer!, 0, readback!, 0, 16);
      backend.endFrame();
      await readback!.mapAsync(GPUMapMode.READ);
      let duration: number;
      try {
        const ticks = new BigUint64Array(readback!.getMappedRange());
        duration = Number(ticks[1]! - ticks[0]!) / 1e6 / count;
      } finally {
        readback!.unmap();
      }
      phase = (phase + 0.6180339887498949) % 1;
      return duration;
    }
    for (const name of ['none', 'ign', 'blueNoise']) {
      await batch(name);
    }
    for (let round = 0; round < rounds; round++) {
      for (const name of round % 2 ? ['blueNoise', 'ign', 'none'] : ['none', 'ign', 'blueNoise']) {
        result[name]!.push(await batch(name));
      }
      scope.postMessage({ type: 'progress', round: round + 1 });
    }
    const median: Record<string, number> = {};
    for (const [name, values] of Object.entries(result)) {
      const sorted = [...values].sort((a, b) => a - b);
      median[name] = (sorted[5]! + sorted[6]!) / 2;
    }
    const validation = await device.popErrorScope();
    if (validation !== null) {
      errors.push(validation.message);
    }
    for (const pass of Object.values(passes)) {
      pass.destroy();
    }
    lut.destroy();
    source.destroy();
    target.destroy();
    backend.releaseTextureResource(noise);
    noise = undefined;
    query.destroy();
    query = undefined;
    backend.releaseBufferResource(resolveBuffer);
    resolveBuffer = undefined;
    backend.releaseBufferResource(readback);
    readback = undefined;
    const final = {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    };
    if (errors.length || Object.values(final).some((value) => value !== 0)) {
      throw new Error(JSON.stringify({ errors, final }));
    }
    return {
      status: 'completed',
      scope:
        'Full product output shader and frozen old shader; isolated 200-pass batches, not presented Scene FPS',
      resolution: [width, height],
      rounds,
      passes: count,
      msPerPass: result,
      medianMsPerPass: median,
      errors,
      final,
      adapter: { vendor: backend.adapterInfo.vendor, description: backend.adapterInfo.description },
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    for (const pass of Object.values(passes)) {
      pass.destroy();
    }
    lut.destroy();
    source.destroy();
    target.destroy();
    if (noise !== undefined) {
      backend.releaseTextureResource(noise);
    }
    query?.destroy();
    if (resolveBuffer !== undefined) {
      backend.releaseBufferResource(resolveBuffer);
    }
    if (readback !== undefined) {
      backend.releaseBufferResource(readback);
    }
    backend.destroy();
  }
}
/** Forward only bounded diagnostic progress/result; the Worker exclusively owns GPU execution. */
scope.onmessage = (event) => {
  void _run(event.data.canvas, event.data.width, event.data.height).then(
    (result) => scope.postMessage({ type: 'result', result }),
    (error) => scope.postMessage({ type: 'failure', message: String(error.stack ?? error) })
  );
};
