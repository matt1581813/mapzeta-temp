/**
 * Generic linear HDR premultiplied composite pass for an independent unexposed
 * TemporalLayerDisplayInput when scene TAA is disabled (AA off).
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { PostProcessColorPass } from '../../postProcess/PostProcessColorPass.js';
import type { TemporalLayerDisplayInput } from '../../temporalReconstruction/TemporalLayerPlugin.js';
import cloudCompositeSharedCode from '../../../gpu/shaderLibrary/cloudCompositeShared.wgsl';
import code from './shaders/cloudHdrComposite.wgsl';

export class CloudHdrCompositePass extends PostProcessColorPass {
  constructor(
    backend: WebGPUBackend,
    source: GPUTextureView,
    layer: TemporalLayerDisplayInput,
    signal: AbortSignal
  ) {
    super(backend, {
      shaderId: 'mapzeta/clouds/hdrComposite',
      label: 'Temporal layer linear HDR composite',
      code: code + '\n' + cloudCompositeSharedCode,
      colorFormat: 'rgba32float',
      uniforms: { members: [{ name: 'composition', type: 'vec4<f32>' }] },
      values: { composition: layer.composition },
      sourceViews: [
        source,
        layer.colors[0],
        layer.colors[1],
        layer.complete[0],
        layer.complete[1],
        layer.silhouetteOverride,
      ],
      signal,
    });
  }

  encode(
    encoder: GPUCommandEncoder,
    target: GPUTextureView,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    this.encodePrepared(encoder, target, true, undefined, undefined, undefined, timestampWrites);
  }
}
