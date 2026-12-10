import type { PostProcessColorPassOptions } from '../postProcess/PostProcessColorPass.js';

/** Only the active reader sees this frame's emission. The two TAA history attachments keep the pure resolve. */
export function lightningDisplay(
  options: PostProcessColorPassOptions,
  emission: GPUTextureView | undefined,
  temporal: boolean
): PostProcessColorPassOptions {
  if (!emission) {
    return options;
  }
  const add = `@group(2) @binding(${options.sourceViews.length}) var lightningEmission:texture_2d<f32>;
fn addLightning(source:vec4f,pixel:vec4f)->vec4f{
  let light=textureLoad(lightningEmission,vec2i(pixel.xy),0).rgb;
  return vec4f(source.rgb+light,max(source.a,select(0.,1.,any(light>vec3f(0.)))));
}
`;
  const code = temporal
    ? options.code.replace(
        'fn encodeTemporalDisplay(source:vec4f,pixel:vec4f)->vec4f {',
        'fn encodeTemporalDisplay(unlit:vec4f,pixel:vec4f)->vec4f {\n let source=addLightning(unlit,pixel);'
      )
    : options.code.replace(
        'let source=textureLoad(hdrSceneColor,vec2i(pixel.xy),0);',
        'let source=addLightning(textureLoad(hdrSceneColor,vec2i(pixel.xy),0),pixel);'
      );
  return {
    ...options,
    shaderId: options.shaderId + '/lightning',
    code: add + code,
    sourceViews: [...options.sourceViews, emission],
  };
}
