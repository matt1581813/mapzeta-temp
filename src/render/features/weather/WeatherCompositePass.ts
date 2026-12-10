import { PostProcessColorPass } from '../postProcess/PostProcessColorPass.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import code from './shaders/weatherComposite.wgsl';
/** With scene AA off, composite the independent weather history before the existing display transform. */
export class WeatherCompositePass extends PostProcessColorPass {
  constructor(
    backend: WebGPUBackend,
    source: GPUTextureView,
    colors: readonly GPUTextureView[],
    values: Float64Array,
    signal: AbortSignal
  ) {
    super(backend, {
      shaderId: 'mapzeta/weather/composite',
      label: 'Weather temporal composition',
      code,
      colorFormat: 'rgba32float',
      uniforms: { members: [{ name: 'composition', type: 'vec4<f32>' }] },
      values: { composition: values },
      sourceViews: [source, ...colors],
      signal,
    });
  }
  encode(encoder: GPUCommandEncoder, target: GPUTextureView): void {
    this.encodePrepared(encoder, target, true);
  }
}
