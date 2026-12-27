// Independent Sky/AP publication proofs adapted from accepted Cesium AtmosphereRenderer (Apache-2.0).
import type { AtmosphereSolarGlow } from '../../../../shared/environment/AtmosphereTypes.js';
import type { CapturedAtmosphereView } from './AtmosphereView.js';
import { equalAtmosphereViews } from './AtmosphereCoordinates.js';

export interface AtmosphereViewCombination {
  readonly skyIndex: 0 | 1;
  readonly aerialIndex: 0 | 1;
  readonly index: number;
}
/** A synchronous planning loan; the next plan overwrites it, while combination identities remain stable. */
export interface AtmosphereViewPlan {
  combination: AtmosphereViewCombination;
  view: CapturedAtmosphereView;
  skyChanged: boolean;
  aerialChanged: boolean;
  lowerColumnChanged: boolean;
}
interface Proof {
  skyView: CapturedAtmosphereView | undefined;
  aerialView: CapturedAtmosphereView | undefined;
  lowerColumnView: CapturedAtmosphereView | undefined;
  skyGeneration: number;
  skyLightRevision: number;
  aerialGeneration: number;
  aerialLightRevision: number;
  lowerColumnGeneration: number;
  lowerColumnLightRevision: number;
  glow: AtmosphereSolarGlow | undefined;
}

/** Exactly two destination pairs and four combinations; discarded encoders never overwrite front proof metadata. */
export class AtmosphereViewState {
  readonly combinations: readonly AtmosphereViewCombination[] = Object.freeze([
    Object.freeze({ skyIndex: 0, aerialIndex: 0, index: 0 } as const),
    Object.freeze({ skyIndex: 0, aerialIndex: 1, index: 1 } as const),
    Object.freeze({ skyIndex: 1, aerialIndex: 0, index: 2 } as const),
    Object.freeze({ skyIndex: 1, aerialIndex: 1, index: 3 } as const),
  ]);
  private readonly _proofs: readonly [Proof, Proof] = [_proof(), _proof()];
  private _front: AtmosphereViewCombination | undefined;
  private _open = false;
  private _generation = 0;
  private _lightRevision = 0;
  private _glow: AtmosphereSolarGlow | undefined;
  private readonly _frame: AtmosphereViewPlan = {
    combination: this.combinations[0]!,
    view: undefined as unknown as CapturedAtmosphereView,
    skyChanged: false,
    aerialChanged: false,
    lowerColumnChanged: false,
  };
  /** Actual accepted combination, absent before a complete submitted view. */
  get front(): AtmosphereViewCombination | undefined {
    return this._front;
  }
  /** Select independent published matches or non-front destinations from exact admitted numerical dependencies.
   * @param view Current immutable Camera capture.
   * @param generation Retained completed medium generation.
   * @param lightRevision Actual physical source revision, excluding display exposure.
   * @param glow Resolved artistic solar-source values; irrelevant to AP.
   * @returns Reused synchronous plan; no GPU operation/submit or proof publication occurs.
   * @throws Error while another frame remains unsettled.
   */
  plan(
    view: CapturedAtmosphereView,
    generation: number,
    lightRevision: number,
    glow: AtmosphereSolarGlow
  ): AtmosphereViewPlan {
    if (this._open) {
      throw new Error('Atmosphere view plan is already open.');
    }
    let sky: 0 | 1 | undefined;
    let aerial: 0 | 1 | undefined;
    const skyDestination = this._front?.skyIndex === 0 ? 1 : 0;
    const aerialDestination = this._front?.aerialIndex === 0 ? 1 : 0;
    for (let index = 0; index < 2; index++) {
      const proof = this._proofs[index]!;
      const previous = proof.glow;
      if (
        proof.skyGeneration === generation &&
        proof.skyLightRevision === lightRevision &&
        equalAtmosphereViews(proof.skyView, view, true) &&
        (previous === glow ||
          (previous !== undefined &&
            previous.strength === glow.strength &&
            previous.radiusScale === glow.radiusScale &&
            previous.softness === glow.softness &&
            previous.edgeStrength === glow.edgeStrength))
      ) {
        sky = index as 0 | 1;
      }
      if (
        proof.aerialGeneration === generation &&
        proof.aerialLightRevision === lightRevision &&
        equalAtmosphereViews(proof.aerialView, view)
      ) {
        aerial = index as 0 | 1;
      }
    }
    const frame = this._frame;
    frame.skyChanged = sky === undefined;
    frame.aerialChanged = aerial === undefined;
    sky ??= skyDestination;
    aerial ??= aerialDestination;
    const aerialProof = this._proofs[aerial]!;
    frame.lowerColumnChanged =
      frame.aerialChanged &&
      !view.orthographic &&
      !(
        aerialProof.lowerColumnGeneration === generation &&
        aerialProof.lowerColumnLightRevision === lightRevision &&
        aerialProof.lowerColumnView !== undefined &&
        !aerialProof.lowerColumnView.orthographic &&
        equalAtmosphereViews(aerialProof.lowerColumnView, view, true)
      );
    frame.combination = this.combinations[sky * 2 + aerial]!;
    frame.view = view;
    this._generation = generation;
    this._lightRevision = lightRevision;
    this._glow = glow;
    this._open = true;
    return frame;
  }
  /**
   * @param submitted Actual fully encoded/native-accepted outcome from the renderer.
   * @returns No value; commit both dependent outputs together or keep every published proof unchanged.
   */
  settle(submitted: boolean): void {
    if (!this._open) {
      return;
    }
    this._open = false;
    if (!submitted) {
      return;
    }
    const frame = this._frame;
    const sky = this._proofs[frame.combination.skyIndex];
    const aerial = this._proofs[frame.combination.aerialIndex];
    sky.skyView = frame.view;
    sky.skyGeneration = this._generation;
    sky.skyLightRevision = this._lightRevision;
    sky.glow = this._glow;
    aerial.aerialView = frame.view;
    aerial.aerialGeneration = this._generation;
    aerial.aerialLightRevision = this._lightRevision;
    if (!frame.view.orthographic) {
      aerial.lowerColumnView = frame.view;
      aerial.lowerColumnGeneration = this._generation;
      aerial.lowerColumnLightRevision = this._lightRevision;
    }
    this._front = frame.combination;
  }
}
/**
 * @private The two initially unpublished native destinations have no valid numerical proofs.
 */
function _proof(): Proof {
  return {
    skyView: undefined,
    aerialView: undefined,
    lowerColumnView: undefined,
    skyGeneration: 0,
    skyLightRevision: 0,
    aerialGeneration: 0,
    aerialLightRevision: 0,
    lowerColumnGeneration: 0,
    lowerColumnLightRevision: 0,
    glow: undefined,
  };
}
