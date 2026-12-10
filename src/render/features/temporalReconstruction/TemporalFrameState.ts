// Accepted SceneWebGPUTemporalReconstructionStage frame policy (Cesium,Apache-2.0).
import type { Cartesian3 } from '@cesium/core';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { AntiAliasingSnapshot } from '../../../shared/postProcess/AntiAliasingConfiguration.js';
import type { NaturalLightSnapshot } from '../environment/lighting/NaturalLightingState.js';
import type { TemporalHistory } from './TemporalHistory.js';

/** Reused Scene-local numeric/reference inputs;no snapshot or mutable Camera loan becomes accepted history. */
export interface TemporalFrameInput {
  timestamp: number;
  configuration: AntiAliasingSnapshot;
  exposureEV100: number;
  inputProfile: 'cesium' | 'unreal' | 'sdr' | 'linear-sdr' | 'compatibility';
  inputGamma: number | undefined;
  naturalLighting: boolean;
  lightSnapshot: NaturalLightSnapshot;
  atmosphereConfiguration: object | undefined;
  celestialRevision: number;
  /** Changes only when the disk or halo multipliers change. */
  celestialAppearanceRevision?: number;
  sunDirectionWC: Readonly<Cartesian3>;
  moonDirectionWC: Readonly<Cartesian3>;
  moonVisible: boolean;
}

/** One geometry-history owner's photometric/rejection continuity,shared across same-extent HDR record replacements. */
export class TemporalFrameState {
  weight = 0.04;
  groundScale = 1;
  skyScale = 1;
  flags = 0;
  private readonly _directions = new Float64Array(6);
  private readonly _previousDirections = new Float64Array(6);
  private _previousProfile: 'cesium' | 'unreal' | 'sdr' | 'linear-sdr' | 'compatibility' | undefined;
  private _previousCelestial = -1;
  private _previousCelestialAppearance: number | undefined;
  private _previousLight: NaturalLightSnapshot | undefined;
  private _previousAtmosphere: object | undefined;
  private _previousGamma: number | undefined;
  private _input: TemporalFrameInput | undefined;
  /**
   * @param history Existing sole geometry/accepted-submit history owner;this policy owns no target or queue.
   */
  constructor(private readonly _history: TemporalHistory) {}
  /** Capture original rejection/accumulation inputs before geometry begins its native transaction.
   * @param input Reused actual published Scene controls and borrowed current Camera view,valid through synchronous settlement.
   * @param view Actual current view,borrowed only for this synchronous computation.
   * @returns No value;only a cross-color-profile discontinuity invalidates the existing history immediately.
   */
  capture(input: TemporalFrameInput, view: FrameView): void {
    const h = this._history;
    if (h.valid && input.inputProfile !== this._previousProfile) {
      h.invalidate('hdr-input-profile');
    }
    this._input = input;
    const delta = h.previousTimestamp === undefined ? 1000 / 60 : input.timestamp - h.previousTimestamp;
    this.weight = 1 - Math.pow(1 - input.configuration.currentFrameWeight, delta * 0.06);
    const ratio = h.valid ? 2 ** (h.previousExposureEV100 - input.exposureEV100) : 1;
    const physical = input.inputProfile === 'unreal';
    const sdr = input.inputProfile === 'sdr' || input.inputProfile === 'linear-sdr';
    this.groundScale = !sdr && (physical || input.naturalLighting) ? ratio : 1;
    this.skyScale = sdr ? 1 : ratio;
    this.flags = ratio !== 1 && !physical ? 1 : 0;
    // A display-referred sky cannot be rescaled linearly after its exposure changes.
    if (sdr && ratio !== 1) {
      this.flags |= 2;
    }
    if (h.valid && view.depthConvention === 'reverse-z-finite-orthographic') {
      const previous = h.previousView;
      const current = view.viewMatrix;
      const direction =
        previous[2]! * current[2]! + previous[6]! * current[6]! + previous[10]! * current[10]!;
      if (direction < 1 - 1e-12) {
        this.flags |= 2;
      }
    }
    const directions = this._directions;
    const sun = input.sunDirectionWC;
    const moon = input.moonDirectionWC;
    directions[0] = sun.x;
    directions[1] = sun.y;
    directions[2] = sun.z;
    directions[3] = moon.x;
    directions[4] = moon.y;
    directions[5] = moon.z;
    if (h.valid && input.celestialRevision !== this._previousCelestial) {
      const old = this._previousDirections;
      const pixelsPerRadian =
        0.5 * Math.max(Math.abs(view.projection[0]!) * h.width, Math.abs(view.projection[5]!) * h.height);
      const sunMotion = Math.hypot(
        directions[0]! - old[0]!,
        directions[1]! - old[1]!,
        directions[2]! - old[2]!
      );
      const moonMotion = input.moonVisible
        ? Math.hypot(directions[3]! - old[3]!, directions[4]! - old[4]!, directions[5]! - old[5]!)
        : 0;
      if (Math.max(sunMotion, moonMotion) * pixelsPerRadian > 0.5) {
        this.flags |= 2;
      }
    }
    if (h.valid && input.atmosphereConfiguration !== this._previousAtmosphere) {
      this.flags |= 6;
    }
    if (h.valid && input.celestialAppearanceRevision !== this._previousCelestialAppearance) {
      this.flags |= 2;
    }
    if (h.valid && input.inputGamma !== this._previousGamma) {
      this.flags |= 8;
    }
    if (
      h.valid &&
      input.naturalLighting &&
      input.lightSnapshot !== this._previousLight &&
      _lightingDiscontinuity(this._previousLight!, input.lightSnapshot)
    ) {
      this.flags |= 4;
    }
  }
  /**
   * @param accepted Actual original native queue.submit acceptance.
   * @returns No value;discard leaves all accepted input identities intact and clears the frame loan.
   */
  settleFrame(accepted: boolean): void {
    const input = this._input;
    this._input = undefined;
    if (input === undefined || !accepted) {
      return;
    }
    this._previousProfile = input.inputProfile;
    this._previousCelestial = input.celestialRevision;
    this._previousCelestialAppearance = input.celestialAppearanceRevision;
    this._previousDirections.set(this._directions);
    this._previousLight = input.lightSnapshot;
    this._previousAtmosphere = input.atmosphereConfiguration;
    this._previousGamma = input.inputGamma;
  }
}
/**
 * @private Original source discontinuity:solar direction/phase animation remains smooth,while explicit source and tint edits reject ground history.
 */
function _lightingDiscontinuity(previous: NaturalLightSnapshot, next: NaturalLightSnapshot): boolean {
  return (
    previous.solar !== next.solar ||
    previous.illuminanceLux !== next.illuminanceLux ||
    previous.color[0] !== next.color[0] ||
    previous.color[1] !== next.color[1] ||
    previous.color[2] !== next.color[2] ||
    previous.moonColor[0] !== next.moonColor[0] ||
    previous.moonColor[1] !== next.moonColor[1] ||
    previous.moonColor[2] !== next.moonColor[2] ||
    (previous.moonIlluminanceLux === 0) !== (next.moonIlluminanceLux === 0) ||
    (!next.solar &&
      (previous.direction[0] !== next.direction[0] ||
        previous.direction[1] !== next.direction[1] ||
        previous.direction[2] !== next.direction[2]))
  );
}
