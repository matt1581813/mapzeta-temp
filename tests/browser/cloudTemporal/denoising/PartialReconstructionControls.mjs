import { FragmentControls } from './DenoisingControls.mjs';
import { SCENE_COLOR_SCALE } from '../../../../src/shared/color/SceneColorEncoding.ts';

/** Isolate the two real geometric partial-ray contracts from the optional
 * directional-background experiment and its earlier color assertions.
 */
export async function runPartialReconstructionControls(b, runtime, capture) {
  const scene = runtime._environment._current.clouds.pass;
  const owner = await FragmentControls.create(b, scene, { width: 17, height: 13 });
  let reference;
  try {
    reference = await scene.prepareView({ source: owner.surface.source, coverage: owner.surface.coverage,
      depth: owner.surface.depth, output: 'layer' });
    // Full sampling has no implicit storage scale. Match the unexposed
    // private repair signal before encoding, rather than applying display exposure.
    reference.setPreparedColorScale(SCENE_COLOR_SCALE);
    if (reference._scale !== SCENE_COLOR_SCALE || owner.temporal._repair._scale !== SCENE_COLOR_SCALE)
      throw new Error('Partial/full reference storage scale differs from the private cloud signal');
    const partial = await owner.frame(capture, {
      name: 'paired-real-thin-foreground-exact-target-ray-repair', phase: 0, checker: false,
      surfaceMode: 'thin', surfaceDistance: 4000, repair: true, referencePass: reference, targetPixel: [8, 6],
    });
    if (partial.target.diagnostic[0] !== 8 || partial.target.complete !== 0 || partial.target.count !== 0 ||
      partial.target.front !== partial.target.referenceFront ||
      partial.target.color.some((value, index) => value !== partial.target.referenceColor[index]))
      throw new Error('Actual paired geometric partial repair differs from current full kernel ' + JSON.stringify(partial));
    const disoccluded = await owner.frame(capture, {
      name: 'paired-removed-thin-foreground-rejects-partial-history', phase: 0, checker: false,
      currentColor: 1, currentFront: 1000, targetPixel: [8, 6],
    }, false);
    if (disoccluded.target.diagnostic[0] !== 7 || disoccluded.target.color[0] !== 1 ||
      disoccluded.target.color[3] !== .5 || disoccluded.target.complete !== 1 || disoccluded.target.count !== 0)
      throw new Error('Paired partial history leaked after actual foreground removal ' + JSON.stringify(disoccluded));
    return { rows: [partial, disoccluded], statistics: { status: 'not_run' }, controls: { status: 'passed' },
      partial: { status: 'passed', cases: 2, nonzeroPartialCloudObserved: partial.target.referenceColor[3] > 0,
        scope: 'Real rasterized thin depth, actual production repair/full kernel and removed-foreground rejection. A zero-opacity reference is recorded as such, not evidence of a nonzero partial integral.' },
      adapter: { vendor: b.device.adapterInfo.vendor, architecture: b.device.adapterInfo.architecture } };
  } finally {
    if (reference) scene.releaseView(reference);
    owner.destroy();
  }
}
