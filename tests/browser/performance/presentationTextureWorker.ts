// Static import order installs the test-only native lifecycle port before the ordinary numeric observer is constructed.
import { inspectPresentationTextureLifetime } from './presentationTextureLifetime.js';
import { exportPerformance as exportRandom } from './randomSceneWorker.js';
export {
  measureRandomMotion,
  measurePerformance,
  finishStartupObservation,
  inspectPreparation,
  inspectImageryBudget,
} from './randomSceneWorker.js';
/** Export the unchanged numeric recorder with explicit presentation-retirement counters at stopped-window boundaries. */
export function exportPerformance() {
  return { ...exportRandom(), presentationTextureLifetime: inspectPresentationTextureLifetime() };
}
