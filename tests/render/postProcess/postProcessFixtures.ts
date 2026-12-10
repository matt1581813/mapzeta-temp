import type { SceneColorOwner } from '../../../src/render/gpu/SceneColorTarget.js';
import { PostProcessStageContract } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import type { PostProcessStageOptions } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import type {
  PostProcessResource,
  PostProcessStage,
  PostProcessFrame,
} from '../../../src/render/features/postProcess/PostProcessTypes.js';

/** Native allocation/view/release recording only; actual target, graph and pipeline policy remain production code. */
export class PostProcessOwner implements SceneColorOwner {
  deviceGeneration = 1;
  destroyed = false;
  readonly device = { limits: { maxTextureDimension2D: 8192 } };
  readonly created: GPUTextureDescriptor[] = [];
  readonly released: GPUTexture[] = [];
  failAt = -1;
  /**
   * @param descriptor Actual target creation input.
   * @returns Opaque native seam identity.
   * @throws Injected allocation error.
   */
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture {
    if (this.created.length === this.failAt) {
      throw new Error('fixture allocation failure');
    }
    this.created.push(descriptor);
    return { label: descriptor.label } as GPUTexture;
  }
  /**
   * @param texture Created parent.
   * @returns Opaque view of that parent; no resource policy is implemented here.
   */
  createTextureView(texture: GPUTexture): GPUTextureView {
    return { label: texture.label } as GPUTextureView;
  }
  /**
   * @param texture Actual parent production asks to release.
   * @returns No value; record native retirement.
   */
  releaseTextureResource(texture: GPUTexture): void {
    this.released.push(texture);
  }
}
/**
 * @param id Logical color identity.
 * @param domain Color meaning.
 * @param lifetime Plan ownership.
 * @param resolution Extent class.
 * @returns Original16x8FP16 descriptor.
 */
export function postColor(
  id: string,
  domain: PostProcessResource['descriptor']['domain'],
  lifetime: NonNullable<PostProcessResource['lifetime']>,
  resolution: PostProcessResource['descriptor']['resolution'] = 'output'
): PostProcessResource {
  return {
    id,
    resourceType: 'texture',
    lifetime,
    descriptor: { domain, resolution, width: 16, height: 8, format: 'rgba16float' },
  };
}
/**
 * @param phase Original stage phase.
 * @param input Logical source.
 * @param output Logical destination.
 * @param extra Original contract overrides.
 * @returns A prepared CPU stage recording only caller execution/settlement.
 */
export function postStage(
  phase: PostProcessStageOptions['phase'],
  input: PostProcessResource,
  output: PostProcessResource,
  extra: Partial<PostProcessStageOptions> = {}
) {
  const frames: PostProcessFrame[] = [];
  const settlements: boolean[] = [];
  const stage: PostProcessStage & { frames: PostProcessFrame[]; settlements: boolean[] } = {
    contract: new PostProcessStageContract({
      name: phase + '-' + output.id,
      phase,
      colorInput: input.id,
      colorOutput: output.id,
      inputDomain: input.descriptor.domain,
      outputDomain: output.descriptor.domain,
      inputResolution: input.descriptor.resolution,
      outputResolution: output.descriptor.resolution,
      ...extra,
    }),
    frames,
    settlements,
    /** Record the real pipeline's reused context, without duplicating execution policy. */
    encode(_encoder, frame) {
      frames.push(frame);
    },
    /** Record actual accepted/discarded notification. */
    settleFrame(accepted) {
      settlements.push(accepted);
    },
  };
  return stage;
}
