import type { DestructionCenterSpace } from '../../../shared/destruction/DestructionVolumeProtocol.js';
import type { RbVec3 } from '../../../shared/protocol/RigidBodyProtocol.js';
import type { DestructionWorldHandle, ActiveDestructionPreset } from '../DestructionWorldHandle.js';

export interface TornadoStripOptions {
  /** Base orbit center around the building in anchorRelative ENU meters (default `[0, 0, 0]`). */
  readonly center?: RbVec3 | undefined;
  readonly centerSpace?: DestructionCenterSpace | undefined;
  /** Funnel orbit radius around the building facade (default `38` m). */
  readonly orbitRadius?: number | undefined;
  /** Angular sweep speed in rad/s (default `0.55`). */
  readonly orbitSpeed?: number | undefined;
  /** Vortex wind influence radius in meters (default `130`). */
  readonly vortexRadius?: number | undefined;
  /** Vortex cylinder height in meters (default `540`). */
  readonly height?: number | undefined;
  /** Starting strip height above ground in meters (default `35`). */
  readonly startHeight?: number | undefined;
  /** Vertical ascent rate of the facade stripping band in m/s (default `18`). */
  readonly climbSpeed?: number | undefined;
  /** Tangential swirl acceleration in m/s² (default `46`). */
  readonly swirlStrength?: number | undefined;
  /** Vertical suction acceleration in m/s² (default `26`). */
  readonly upwardLift?: number | undefined;
  /** Fraction of intact glass panels in each wave cylinder to strip in (0, 1] (default `0.35`). */
  readonly destructionRatio?: number | undefined;
  /** Scale-adaptive shard density percentage in [0.05, 1.0] per stripped glass panel. */
  readonly fractureDensity?: number | undefined;
  /** Safety upper cap on glass panels stripped per wave (default `6`). */
  readonly targetsPerWave?: number | undefined;
  /** Interval between stripping waves in ms (default `480`). */
  readonly waveIntervalMs?: number | undefined;
  /** Maximum total waves before auto-stopping stripping (vortex remains until stopped; default `14`). */
  readonly maxWaves?: number | undefined;
  readonly fieldId?: number | undefined;
}

/**
 * Continuous tornado facade-stripping preset:
 * drives a moving Rankine vortex field inside the Rapier3D WASM rigid-body world while periodically
 * tearing intact curtain-wall glass panels off the building along the funnel's path and pulling them
 * directly into the swirling updraft.
 */
export function createTornadoStripPreset(
  world: DestructionWorldHandle,
  options: TornadoStripOptions = {}
): ActiveDestructionPreset {
  const baseCenter: RbVec3 = options.center ?? [0, 0, 0];
  const centerSpace: DestructionCenterSpace = options.centerSpace ?? 'anchorRelative';
  const orbitRadius = options.orbitRadius ?? 38;
  const orbitSpeed = options.orbitSpeed ?? 0.55;
  const vortexRadius = options.vortexRadius ?? 165;
  const height = options.height ?? 460;
  const startHeight = options.startHeight ?? 35;
  const climbSpeed = options.climbSpeed ?? 18;
  const swirlStrength = options.swirlStrength ?? 56;
  const upwardLift = options.upwardLift ?? 46;
  const destructionRatio = options.destructionRatio ?? 0.35;
  const fractureDensity = options.fractureDensity;
  const targetsPerWave = Math.max(1, Math.min(12, options.targetsPerWave ?? 6));
  const waveIntervalMs = Math.max(200, options.waveIntervalMs ?? 480);
  const maxWaves = Math.max(1, options.maxWaves ?? 14);
  const fieldId = options.fieldId ?? 1002;

  let active = true;
  let wavesRun = 0;
  let inFlight = false;
  const startTimeMs = performance.now();

  const currentFunnelPos = (elapsedSec: number): RbVec3 => {
    const theta = elapsedSec * orbitSpeed;
    return [
      baseCenter[0] + Math.cos(theta) * orbitRadius,
      baseCenter[1] + Math.sin(theta) * orbitRadius,
      baseCenter[2],
    ];
  };

  const pushVortexField = (elapsedSec: number): Promise<void> => {
    const funnel = currentFunnelPos(elapsedSec);
    return world.setField({
      id: fieldId,
      kind: 'vortex',
      center: funnel,
      centerSpace,
      axis: [0, 0, 1],
      radius: vortexRadius,
      height,
      strength: swirlStrength,
      upwardLift,
      inwardPull: swirlStrength * 0.48,
      turbulence: 9,
      angularStrength: 1.0,
      falloff: 'smoothstep',
      oneShot: false,
    });
  };

  const runWave = async (): Promise<void> => {
    if (!active || inFlight) {
      return;
    }
    inFlight = true;
    try {
      const elapsedSec = (performance.now() - startTimeMs) * 0.001;
      await pushVortexField(elapsedSec);
      if (!active || wavesRun >= maxWaves) {
        return;
      }
      wavesRun++;
      const funnel = currentFunnelPos(elapsedSec);
      const bandZ = Math.min(height * 0.78, startHeight + elapsedSec * climbSpeed);
      await world.fractureVolume({
        query: {
          shape: 'cylinder',
          center: [funnel[0], funnel[1], bandZ],
          centerSpace,
          radius: Math.max(28, orbitRadius * 1.15),
          height: 36,
          materialFilter: 'glass',
          destructionRatio,
          maxTargets: targetsPerWave,
          excludeDestroyed: true,
        },
        fracture: {
          pattern: 'radialGlass',
          material: 'glass',
          pieceCount: 10,
          ...(fractureDensity === undefined ? {} : { fractureDensity }),
          impulse: 6,
          angularImpulse: 10,
          allowSecondaryFracture: true,
          maxFractureLevel: 2,
        },
      });
    } catch (error: unknown) {
      if (active) {
        console.warn('[MapZeta TornadoStripPreset] wave failed:', error);
      }
    } finally {
      inFlight = false;
    }
  };

  void runWave();
  const timer = setInterval(() => {
    void runWave();
  }, waveIntervalMs);

  return {
    id: `tornado-strip:${fieldId}`,
    get active(): boolean {
      return active;
    },
    async stop(): Promise<void> {
      if (!active) {
        return;
      }
      active = false;
      clearInterval(timer);
      await world.removeField(fieldId).catch(() => undefined);
    },
  };
}
