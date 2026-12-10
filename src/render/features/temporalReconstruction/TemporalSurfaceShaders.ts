import uniformsCode from './shaders/temporalSurfaceUniforms.wgsl';
import vertexCode from './shaders/temporalSurfaceVertex.wgsl';
import fragmentCode from './shaders/temporalSurfaceFragment.wgsl';
import translucentCode from './shaders/temporalTranslucentFragment.wgsl';
import { temporalSurfaceEncodingShader } from './shaders/temporalSurfaceEncoding.js';
const varyings = '@location(8) currentClip:vec4f,@location(9) previousClip:vec4f,';

/** Compile-time composition of explicit shader asset slots. Stable frames never prepare or rewrite source. */
export class TemporalSurfaceShaders {
  /**
   * @param code Prepared feature vertex source,including high/low helpers and explicit temporal output/write slots.
   * @param output Actual local output variable from this shader asset.
   * @param position Actual local vertex parameter.
   * @returns Temporal variant with the same current color/geometry arithmetic.
   */
  static vertex(code: string, output: 'output' | 'out', position: 'position' | 'relativePosition'): string {
    return (
      uniformsCode +
      vertexCode +
      code
        .replace('/*TEMPORAL_VARYINGS*/', varyings)
        .replace(
          '/*TEMPORAL_VERTEX_WRITE*/',
          `${output}.currentClip=${output}.position;${output}.previousClip=temporalPreviousClip(${position});`
        )
    );
  }
  /**
   * @param code Prepared feature fragment source with explicit varyings,entry-result and color-expression slots.
   * @returns Same color body with original motion/true-surface extra outputs and independent attachment blending.
   */
  static fragment(code: string): string {
    return (
      uniformsCode +
      temporalSurfaceEncodingShader +
      fragmentCode +
      code
        .replace('/*TEMPORAL_VARYINGS*/', varyings)
        .replace('/*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f', 'TemporalSurfaceOutput')
        .replace('/*TEMPORAL_RETURN_BEGIN*/', 'temporalSurfaceOutput(')
        .replace('/*TEMPORAL_RETURN_END*/', ',input.currentClip,input.previousClip,input.position.z)')
    );
  }

  /** Retain blended color and publish actual coverage without allocating a per-draw motion uniform. */
  static translucentFragment(code: string, staticGlassDepth?: string): string {
    return (
      temporalSurfaceEncodingShader +
      translucentCode +
      code
        .replace('/*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f', 'TemporalTranslucentOutput')
        .replace(
          '/*TEMPORAL_RETURN_BEGIN*/',
          staticGlassDepth ? 'temporalStaticGlassOutput(' : 'temporalTranslucentOutput('
        )
        .replace('/*TEMPORAL_RETURN_END*/', staticGlassDepth ? `, ${staticGlassDepth})` : ')')
    );
  }
}
