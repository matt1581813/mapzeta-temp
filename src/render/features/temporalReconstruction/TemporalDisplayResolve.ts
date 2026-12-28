// Combines the existing Cesium temporal/display WGSL; UE variant retains Epic's source notices.
import type { PostProcessColorPassOptions } from '../postProcess/PostProcessColorPass.js';
import { PostProcessStageContract } from '../postProcess/PostProcessStageContract.js';
import { TemporalResolveParameters, temporalResolveUniforms } from './TemporalResolveParameters.js';
import type { TemporalResolveValues } from './TemporalResolveParameters.js';
import { TemporalResolveRoles } from './TemporalResolveRoles.js';
import type { TemporalHistoryFrame } from './TemporalHistory.js';
import type { TemporalReconstructionStrategy } from './TemporalReconstructionStrategy.js';
import type { TemporalSceneSignal } from './TemporalSignal.js';
import type { TemporalLayerDisplayInput } from './TemporalLayerPlugin.js';
import temporalCode from './shaders/temporalResolve.wgsl';
import cloudCompositeSharedCode from '../../gpu/shaderLibrary/cloudCompositeShared.wgsl';
import cloudComposition from './shaders/cloudDisplayComposition.wgsl';
import { temporalSurfaceEncodingShader } from './shaders/temporalSurfaceEncoding.js';

/** Two independent cloud roles, already in fixed unexposed SCENE_COLOR_SCALE storage. */
export type TemporalCloudDisplayInput = TemporalLayerDisplayInput;

/** Fixed real read/write role; only raster parameters change, while targets stay owned by TemporalGeometry. */
export interface TemporalDisplayInput {
  readonly signal: TemporalSceneSignal;
  readonly read: TemporalHistoryFrame;
  readonly output: TemporalHistoryFrame;
  readonly values: TemporalResolveValues;
  readonly cloud?: TemporalCloudDisplayInput;
}

/** The existing scene TAA, prepared for the real Cesium/UE fused display consumers. */
export const sceneTaaStrategy: TemporalReconstructionStrategy = Object.freeze<TemporalReconstructionStrategy>(
  {
    surfaceRequirements: Object.freeze({ motion: true, surfaceDepth: true, previousPose: true }),
    // 当前只借用场景 TAA 的已接受前态。云的体积重建另有 owner，不能在这里推进它的历史或重复空气积分。
    prepare(geometry, state, configuration) {
      const history = geometry.history;
      const parameters = new TemporalResolveParameters(history, configuration);
      return {
        resources: [TemporalResolveRoles.resources(geometry, 0), TemporalResolveRoles.resources(geometry, 1)],
        outputs: [history.frames[1], history.frames[0]],
        parameters,
        createStage(display, encode, cloud = false, colorInput = 'commonHdr') {
          const layerReads =
            typeof cloud === 'boolean'
              ? cloud
                ? ['cloudCurrentColor', 'cloudCurrentComplete']
                : []
              : cloud;
          return {
            contract: new PostProcessStageContract({
              name: 'TAA resolve and ' + (display === 'unreal' ? 'UE SDR display' : 'Cesium HDR display'),
              phase: 'temporal-display-output',
              colorInput,
              colorOutput: 'presentation',
              inputDomain: 'scene-linear',
              outputDomain: 'display-encoded',
              inputResolution: 'internal',
              outputResolution: 'output',
              history: true,
              reads: [
                colorInput,
                'temporalMotion',
                'temporalSurface',
                'historyColor',
                'historyDepth',
                ...layerReads,
              ],
              writes: ['temporalColor', 'temporalDepth', 'presentation'],
            }),
            encode,
            // Geometry/history/pose/jitter settle separately in Backend's existing finally boundary.
            settleFrame: state.settleFrame.bind(state),
          };
        },
        bindColor(currentColor, cloud) {
          const signal: TemporalSceneSignal = {
            currentColor,
            motion: history.motion,
            surface: history.surface,
            history,
          };
          return [
            {
              signal,
              read: signal.history.frames[0],
              output: signal.history.frames[1],
              values: parameters.values,
              ...(cloud === undefined ? {} : { cloud }),
            },
            {
              signal,
              read: signal.history.frames[1],
              output: signal.history.frames[0],
              values: parameters.values,
              ...(cloud === undefined ? {} : { cloud }),
            },
          ];
        },
      };
    },
  }
);
const programs = new Map<string, string>();

/** Prepare one physical MRT program using the exact existing resolve and display math.
 * @param display Existing Cesium/UE display definition,private vector identities,and source/LUT/noise views.
 * @param temporal Complete opposite history role and current commonHDR/motion/surface reads.
 * @param kind Existing display family;never derived or validated during frame encoding.
 * @returns Prepared color/depth/presentation formats,one combined uniform ABI and fixed texture bindings.
 * @throws Only allocation errors;ShaderCompiler reports actual WGSL or binding incompatibility at preparation.
 */
export function createTemporalDisplayOptions(
  display: PostProcessColorPassOptions,
  temporal: TemporalDisplayInput,
  kind: 'cesium' | 'unreal'
): PostProcessColorPassOptions {
  // Both native roles share this exact source and ABI. The first five textures
  // are resolve inputs;only LUT/noise survive from the standalone display list.
  const members = [...temporalResolveUniforms.members];
  const values: Record<string, unknown> = { ...temporal.values };
  for (const member of display.uniforms.members) {
    const name = 'display_' + member.name;
    members.push({ name, type: member.type });
    values[name] = display.values[member.name];
  }
  if (temporal.cloud !== undefined) {
    members.push({ name: 'cloudComposition', type: 'vec4<f32>' });
    values.cloudComposition = temporal.cloud.composition;
  }
  const key = kind + (temporal.cloud === undefined ? '' : '/cloud');
  let code = programs.get(key);
  if (code === undefined) {
    code = _compose(display.code, display.uniforms.members, kind, temporal.cloud !== undefined);
    programs.set(key, code);
  }
  return {
    ...display,
    shaderId: display.shaderId + '/temporal' + (temporal.cloud === undefined ? '' : '/cloud'),
    label: 'TAA resolve and true raster-depth history + ' + display.label,
    code,
    colorFormat: 'rgba32float',
    secondaryColorFormat: 'r32float',
    tertiaryColorFormat: display.colorFormat,
    uniforms: { members },
    values,
    sourceViews: [
      temporal.signal.currentColor.view,
      temporal.signal.motion.view,
      temporal.signal.surface.view,
      temporal.read.color.view,
      temporal.read.depth.view,
      ...display.sourceViews.slice(1),
      ...(temporal.cloud?.colors ?? []),
      ...(temporal.cloud?.complete ?? []),
      ...(temporal.cloud !== undefined ? [temporal.cloud.silhouetteOverride] : []),
    ],
  };
}

/** Splice the owned entry points once at program preparation;feature shader math stays verbatim.
 * @private
 * @param display Original complete feature WGSL.
 * @param members Original display uniform names/types,appended after the unchanged192-byte resolve block.
 * @param kind Known family selects its original helper start and two optional texture declarations.
 * @returns Cached WGSL writing original FP32 history/depth and separately encoded UNORM display.
 * @throws No parser fallback;changed incompatible owned shader structure fails native compilation.
 */
function _compose(
  display: string,
  members: PostProcessColorPassOptions['uniforms']['members'],
  kind: 'cesium' | 'unreal',
  cloud: boolean
): string {
  let fields = members.map((member) => '  display_' + member.name + ': ' + member.type + ',').join('\n');
  if (cloud) {
    fields += '\n  cloudComposition: vec4f,';
  }
  const resolve = temporalCode
    .replace('  options: vec4f,', '  options: vec4f,\n' + fields)
    .replace(
      '@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->TemporalOutput {',
      'fn resolveTemporal(pixel:vec4f)->TemporalOutput {'
    );
  const prefix = kind === 'unreal' ? 'ueDisplay.' : 'hdrDisplay.';
  const notice = display.slice(0, display.indexOf('struct '));
  const helpers = display
    .slice(display.indexOf(kind === 'unreal' ? 'fn ueLutLoad' : 'fn displayLinearToSrgb'))
    .replaceAll(prefix, 'temporal.display_')
    .replace(
      '@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {',
      'fn encodeTemporalDisplay(source:vec4f,pixel:vec4f)->vec4f {'
    )
    .replace('let source=textureLoad(hdrSceneColor,vec2i(pixel.xy),0);', '');
  const textures =
    kind === 'unreal'
      ? '@group(2) @binding(5) var colorLut:texture_2d<f32>;\n@group(2) @binding(6) var blueNoise:texture_2d<f32>;\n'
      : '';
  const cloudTextures = cloud
    ? `@group(2) @binding(${kind === 'unreal' ? 7 : 5}) var cloudColor0:texture_2d<f32>;
@group(2) @binding(${kind === 'unreal' ? 8 : 6}) var cloudColor1:texture_2d<f32>;
@group(2) @binding(${kind === 'unreal' ? 9 : 7}) var cloudComplete0:texture_2d<f32>;
@group(2) @binding(${kind === 'unreal' ? 10 : 8}) var cloudComplete1:texture_2d<f32>;
@group(2) @binding(${kind === 'unreal' ? 11 : 9}) var cloudOverride:texture_2d<f32>;\n`
    : '';
  return (
    notice +
    temporalSurfaceEncodingShader +
    resolve +
    '\n' +
    textures +
    cloudTextures +
    (cloud ? cloudCompositeSharedCode + '\n' + cloudComposition : '') +
    helpers +
    `
struct TemporalDisplayOutput {
  @location(0) color:vec4f,
  @location(1) rawDepth:f32,
  @location(2) display:vec4f,
};
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->TemporalDisplayOutput {
  let resolved=resolveTemporal(pixel);
  var output:TemporalDisplayOutput;
  output.color=resolved.color;
  output.rawDepth=resolved.rawDepth;
  output.display=encodeTemporalDisplay(${cloud ? 'composeTemporalCloud(resolved.color,pixel)' : 'resolved.color'},pixel);
  return output;
}
`
  );
}
