// Additional original native UE/TAA integration assertions;reuse the actual quality Scene without a second renderer.
export * from '../temporalQuality/sceneWorker.js';
import { getTemporalQualityState, captureNextTemporalQuality } from '../temporalQuality/sceneWorker.js';
import { HdrScenePasses } from '../../../src/render/features/postProcess/hdr/HdrScenePasses.js';
import { UnrealSdrLutPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrLutPass.js';
import type { HdrScenePassOptions } from '../../../src/render/features/postProcess/hdr/HdrScenePasses.js';
let temporal: HdrScenePassOptions['temporal'];
let lutEncodes = 0;
const create = HdrScenePasses.create;
const encode = UnrealSdrLutPass.prototype.encode;
/** Observe the actual prepared shared geometry/frame-policy owner;no history state is fabricated or advanced by this probe. */
HdrScenePasses.create = async function (options) {
  const owner = await create.call(this, options);
  if (options.temporal !== undefined) {
    temporal = options.temporal;
  }
  return owner;
};
/** Count actual native LUT generation,not configuration revisions or method lookups in the product frame path. */
UnrealSdrLutPass.prototype.encode = function (...args: Parameters<typeof encode>) {
  lutEncodes++;
  return encode.apply(this, args);
};
/**
 * @returns Actual history identity/epoch/accepted input profile and real LUT encoding count for a finite assertion.
 */
export function getTemporalPhotometryState() {
  const history = temporal?.geometry.history;
  return {
    scene: getTemporalQualityState(),
    lutEncodes,
    temporal:
      history === undefined
        ? undefined
        : {
            historyId: history.id,
            generation: history.generation,
            serial: history.serial,
            valid: history.valid,
            resetReason: history.resetReason,
            inputProfile: (temporal!.state as unknown as { _previousProfile: string | undefined })
              ._previousProfile,
          },
  };
}
/** Compute the original full-image raw and decoded RGB means from a real same-encoder FP32 capture.
 * @returns Actual raw/scene-linear averages and captured normalization/submit serial,without tone mapping a synthetic reference.
 * @throws Actual native capture or mapping error.
 */
export async function readTemporalHdrStatistic() {
  const image = await captureNextTemporalQuality({ frames: 2, rgb: true });
  let sum = 0;
  for (const value of image.rgb!) {
    sum += value;
  }
  const radianceMean = sum / (image.width * image.height * 3);
  return {
    rawMean: radianceMean / image.colorNormalization,
    radianceMean,
    normalization: image.colorNormalization,
    serial: image.serial,
    width: image.width,
    height: image.height,
  };
}
