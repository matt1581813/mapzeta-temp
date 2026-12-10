// Codex,2026-11-05: diagnostic ablation entry for artifacts/migration/imageryCompositeTargets/pairedAblation.
// Identical product build;only a returned composite target is retired immediately instead of entering the idle pool,
// which reproduces the pre-pool per-tile create/destroy lifetime. Never used outside this paired measurement.
import {
  ImageryCompositeTargets,
  type ImageryCompositeTarget,
} from '../../../src/render/globe/imagery/ImageryCompositeTargets.js';
export {
  measureRandomMotion,
  measurePerformance,
  finishStartupObservation,
  inspectPreparation,
  inspectImageryBudget,
  exportPerformance,
  observeAllocationAttribution,
} from './randomSceneWorker.js';
(ImageryCompositeTargets.prototype as unknown as { release(target: ImageryCompositeTarget): void }).release =
  function (this: { _retire(target: ImageryCompositeTarget): void }, target: ImageryCompositeTarget): void {
    this._retire(target);
  };
