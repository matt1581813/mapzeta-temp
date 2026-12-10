// Original Cesium operator/input-profile capture adapted from accepted source (Apache-2.0).
import { HdrConfiguration } from '../../../../shared/postProcess/HdrConfiguration.js';
import type { HdrConfigurationSnapshot } from '../../../../shared/postProcess/HdrTypes.js';
import type { Tonemapper } from '../../../../shared/postProcess/Tonemapper.js';

export type CesiumHdrSettingsSnapshot =
  | {
      readonly enabled: false;
      readonly unreal: boolean;
      readonly inputProfile: 'compatibility' | 'unreal';
      readonly configuration: HdrConfigurationSnapshot;
    }
  | {
      readonly enabled: true;
      readonly unreal: false;
      readonly inputProfile: 'cesium';
      readonly tonemapper: Tonemapper;
      readonly operator: 0 | 1 | 2 | 3 | 4;
      readonly exposure: number;
      readonly gamma: number;
      readonly white: readonly number[];
      readonly configuration: HdrConfigurationSnapshot;
    };
const operators = Object.freeze({
  REINHARD: 0,
  MODIFIED_REINHARD: 1,
  FILMIC: 2,
  ACES: 3,
  PBR_NEUTRAL: 4,
} as const);
const disabled: CesiumHdrSettingsSnapshot = Object.freeze({
  enabled: false,
  unreal: false,
  inputProfile: 'compatibility',
  configuration: HdrConfiguration.normalize({}),
});

/** Mutation-time derivative of the authoritative config. No Scene/public-property polling, rendering or automatic-exposure producer is owned here. */
export class CesiumHdrSettings {
  private _snapshot: CesiumHdrSettingsSnapshot = disabled;
  /** Capture a changed validated config, preserving the exact immutable frame value until the next actual control mutation.
   * @param configuration Already normalized HDR snapshot from its receiving owner.
   * @param automaticExposureEnabled Explicit original unsupported private-mode change; supplied only at a configuration boundary.
   * @returns No value; equal input identity retains the same setting without validation, cloning or serialization.
   * @throws Error when native Cesium requests an unimplemented automatic-exposure producer; previous setting remains intact.
   */
  update(configuration: HdrConfigurationSnapshot, automaticExposureEnabled = false): void {
    if (configuration.enabled && configuration.pipeline === 'cesium' && automaticExposureEnabled) {
      throw new Error('Cesium automatic exposure reduction is not yet supported by the WebGPU HDR path.');
    }
    if (configuration === this._snapshot.configuration) {
      return;
    }
    if (!configuration.enabled || configuration.pipeline !== 'cesium') {
      const unreal = configuration.enabled && configuration.pipeline === 'unreal';
      this._snapshot = Object.freeze({
        enabled: false,
        unreal,
        inputProfile: unreal ? 'unreal' : 'compatibility',
        configuration,
      });
      return;
    }
    const { tonemapper, exposure, gamma, white } = configuration.cesium;
    this._snapshot = Object.freeze({
      enabled: true,
      unreal: false,
      inputProfile: 'cesium',
      tonemapper,
      operator: operators[tonemapper],
      exposure,
      gamma,
      white,
      configuration,
    });
  }
  /**
   * @returns Existing complete immutable display setting/profile, without allocation or raw input checks.
   */
  getSnapshot(): CesiumHdrSettingsSnapshot {
    return this._snapshot;
  }
}
