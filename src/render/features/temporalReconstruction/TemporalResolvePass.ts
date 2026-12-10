// Accepted original-resolution temporal resolve (Cesium,Apache-2.0);reference manifest accompanies original22GPU cases.
import { PostProcessColorPass } from '../postProcess/PostProcessColorPass.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { temporalResolveUniforms } from './TemporalResolveParameters.js';
import type { TemporalResolveValues } from './TemporalResolveParameters.js';
import code from './shaders/temporalResolve.wgsl';
import { temporalSurfaceEncodingShader } from './shaders/temporalSurfaceEncoding.js';

/** Fixed five texture identities and the opposite color/depth role,prepared before publication. */
export interface TemporalResolvePassOptions {
  readonly sources: readonly [GPUTextureView, GPUTextureView, GPUTextureView, GPUTextureView, GPUTextureView];
  readonly output: { readonly color: GPUTextureView; readonly depth: GPUTextureView };
  readonly values: TemporalResolveValues;
  readonly presentationFormat?: GPUTextureFormat;
  readonly linearSdr?: boolean;
  readonly signal?: AbortSignal | undefined;
}
const resolveCode = temporalSurfaceEncodingShader + code;

// SDR has already received its display transform. Present the same resolved value
// that enters history, preserving the scene's premultiplied alpha.
const sdrCode =
  resolveCode.replace(
    '@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->TemporalOutput {',
    'fn resolveTemporal(pixel:vec4f)->TemporalOutput {'
  ) +
  `
struct SdrOutput { @location(0) color:vec4f, @location(1) rawDepth:f32, @location(2) display:vec4f, };
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->SdrOutput {
  let result = resolveTemporal(pixel);
  return SdrOutput(result.color, result.rawDepth, result.color);
}
`;

// Keep the resolved history linear; apply the SDR transfer only to the canvas attachment.
const linearSdrCode = sdrCode.replace(
  'return SdrOutput(result.color, result.rawDepth, result.color);',
  'let a=result.color.a; let c=max(result.color.rgb,vec3f(0))/max(a,1e-20);' +
    'let encoded=select(1.055*pow(c,vec3f(1.0/2.4))-0.055,12.92*c,c<=vec3f(.0031308));' +
    'return SdrOutput(result.color,result.rawDepth,vec4f(encoded*a,a));'
);

/** One original full-screen resolve writes unjittered color and true raster-depth history in the same physical pass. */
export class TemporalResolvePass extends PostProcessColorPass {
  /**
   * @param backend Sole Scene native frame/resource owner.
   * @param options Complete stable read/write pairing and shared private192byte storage.
   */
  constructor(
    backend: WebGPUBackend,
    private readonly _resolve: TemporalResolvePassOptions
  ) {
    super(backend, {
      shaderId: _resolve.linearSdr
        ? 'mapzeta/temporal/resolveLinearSdr'
        : _resolve.presentationFormat
          ? 'mapzeta/temporal/resolveSdr'
          : 'mapzeta/temporal/resolve',
      label: 'TAA resolve and true raster-depth history',
      code: _resolve.linearSdr ? linearSdrCode : _resolve.presentationFormat ? sdrCode : resolveCode,
      ...(_resolve.presentationFormat ? { tertiaryColorFormat: _resolve.presentationFormat } : {}),
      colorFormat: 'rgba32float',
      secondaryColorFormat: 'r32float',
      uniforms: temporalResolveUniforms,
      values: _resolve.values,
      sourceViews: _resolve.sources,
      signal: _resolve.signal,
    });
  }
  /**
   * @param encoder Original active Scene encoder after common HDR,before display.
   * @returns No value;history roles settle only at the existing accepted-submit boundary.
   * @throws Actual native uniform/pass or lifetime failure.
   */
  encode(encoder: GPUCommandEncoder, presentation?: GPURenderPassColorAttachment['view']): void {
    this.encodePrepared(encoder, this._resolve.output.color, true, this._resolve.output.depth, presentation);
  }
}
