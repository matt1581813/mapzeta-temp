import {
  deriveDestructionPhysics,
  type DestructionMaterialId,
  type DestructionMaterialSnapshot,
} from '../../../shared/destruction/DestructionMaterialProtocol.js';
import {
  deriveTornadoPhysicsFromWindSpeed,
  getTornadoEfRating,
  readMassDestructionRuntimePatch,
  type DestructionGranularity,
  type MassDestructionEffectKind,
  type MassDestructionRuntimePatch,
  type NormalizedMassDestructionOptions,
  type TornadoEfRating,
} from '../../../shared/destruction/MassDestructionProtocol.js';
import type { FeatureTransformProgramRuntimeSnapshot } from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type { FeatureTransformProgramHandle } from '../../FeatureTransformProgramHandle.js';
import type { ModelCollectionHandle } from '../../ModelCollectionHandle.js';
import type { ActiveDestructionPreset, DestructionWorldHandle } from '../DestructionWorldHandle.js';
import {
  MASS_DESTRUCTION_HELPERS_WGSL,
  MASS_DESTRUCTION_INIT_WGSL,
  MASS_DESTRUCTION_STEP_WGSL,
  MASS_DESTRUCTION_UNIFORM_SCHEMA,
  buildMassDestructionUniforms,
  patchMassDestructionUniforms,
  type MassDestructionUniformValues,
} from './massDestructionShader.js';

export interface MassDestructionSessionSnapshot {
  readonly id: string;
  readonly effect: MassDestructionEffectKind;
  readonly granularity: DestructionGranularity;
  readonly detachRatio: number;
  readonly windSpeed: number;
  readonly efRating: TornadoEfRating;
  readonly sweepSpeed: number;
  readonly active: boolean;
  readonly windEnabled: boolean;
  readonly featureProgram: FeatureTransformProgramRuntimeSnapshot | null;
}

/**
 * Lifecycle handle for a full-building mass destruction session (`feature`, `hybrid`, or `primitive`).
 * - `stopWind()` disables ongoing wind/detachment while keeping airborne panels falling under gravity until auto-sleep.
 * - `stop()` stops wind & local shatter waves (preserving displaced debris on screen until `clearAll()` or `destroyProgram()`).
 * - `destroyProgram()` tears down the GPU `FeatureTransformProgram` and restores intact GPU transforms.
 */
export interface MassDestructionSession extends ActiveDestructionPreset {
  readonly effect: MassDestructionEffectKind;
  readonly granularity: DestructionGranularity;
  readonly windEnabled: boolean;
  /** Patch live GPU uniforms (e.g. gravityScale, detachRatio, swirlStrength, windEnabled) without recompiling WGSL. */
  update(patch: MassDestructionRuntimePatch): Promise<void>;
  /** Turn off ongoing vortex wind & local shatter waves so airborne glass falls cleanly to the ground and auto-sleeps. */
  stopWind(): Promise<void>;
  /** Inspect live GPU FeatureTransformProgram telemetry (null in pure `'primitive'` mode). */
  inspectProgram(): Promise<MassDestructionSessionSnapshot>;
  /** Destroy the underlying GPU FeatureTransformProgram and restore all original feature transforms. */
  destroyProgram(): Promise<void>;
}

/** Compute the exact 3D tornado column contact center matching `mdTornadoContact` in `massDestructionShader.ts`. */
export function computeTornadoContactPoint(
  elapsedSec: number,
  options: NormalizedMassDestructionOptions
): readonly [number, number, number] {
  const t = Math.max(0, elapsedSec);
  const theta = 0.45 + t * options.physics.orbitSpeed;
  const orbitR = options.physics.orbitRadius;
  const minZ = options.target.heightRange[0];
  const maxZ = Math.min(options.target.heightRange[1], Math.max(options.physics.roofCeiling, minZ + 80));
  const span = Math.max(maxZ - minZ - 45, 40);
  const cycle = (t * Math.max(options.detachment.sweepSpeed, 5)) / span;
  const saw = cycle - Math.floor(cycle * 0.5) * 2;
  const tri = saw <= 1 ? saw : 2 - saw;
  const stripZ = minZ + 25 + tri * span;
  return [
    options.physics.centerOffset[0] + Math.cos(theta) * orbitR,
    options.physics.centerOffset[1] + Math.sin(theta) * orbitR,
    stripZ,
  ];
}

let _nextMassSessionSeq = 1;

/** @internal Caller-supplied explicit shatter flags so material defaults apply only where caller omitted overrides. */
export interface MassDestructionExplicitOverrides {
  readonly gpuShardsPerPanel?: boolean | undefined;
  readonly shatterBurstScale?: boolean | undefined;
  readonly keepIntactPanelRatio?: boolean | undefined;
}

/** @internal Session handle extended with registry-driven material hot-sync callback. */
export interface InternalMassDestructionSession extends MassDestructionSession {
  syncMaterialFromRegistry(): Promise<void>;
}

/**
 * Create and start a full-building mass destruction session:
 * - `'feature'`: launches a stateful GPU `FeatureTransformProgram` capable of detaching 100% of all curtain-wall glass at 240 FPS with zero CPU slicing.
 * - `'primitive'`: runs continuous budgeted CPU triangle-mesh slicing + synchronized vortex/blast physics field.
 * - `'hybrid'`: layers both simultaneously, keeping local Primitive shards capped under `shatter.maxActiveShards`.
 */
export async function startMassDestructionPreset(
  world: DestructionWorldHandle,
  models: ModelCollectionHandle,
  options: NormalizedMassDestructionOptions,
  explicitOverrides?: MassDestructionExplicitOverrides
): Promise<InternalMassDestructionSession> {
  const sessionSeq = _nextMassSessionSeq++;
  const sessionId = `mass-destruction:${options.effect}:${options.granularity}:${sessionSeq}`;
  const usesGpuFeature = options.granularity === 'feature' || options.granularity === 'hybrid';
  const usesPrimitive = options.granularity === 'primitive' || options.granularity === 'hybrid';

  let active = true;
  let windEnabled = true;
  let currentMaterialId: DestructionMaterialId | undefined = options.target.materialId;
  let explicitGpuShards = explicitOverrides?.gpuShardsPerPanel === true;
  let explicitBurstScale = explicitOverrides?.shatterBurstScale === true;
  let explicitKeepIntact = explicitOverrides?.keepIntactPanelRatio === true;

  const candidateModelIds =
    options.target.modelIds !== undefined
      ? options.target.modelIds
      : models.list().map((m) => m.id);

  // Opt-in physical interaction: only models that have physical material assigned for `materialFilter`
  // (or an explicit target.materialId override) participate in GPU mass destruction.
  let activeModelIds: readonly number[] | undefined = options.target.modelIds;
  if (currentMaterialId === undefined) {
    const eligibleIds = candidateModelIds.filter(
      (id) => world.materials.resolveMassMaterial(id, options.target.materialFilter) !== undefined
    );
    if (eligibleIds.length === 0) {
      // Check if a scene-wide class default exists even when model list is not yet populated.
      const globalMat = world.materials.resolveMassMaterial(undefined, options.target.materialFilter);
      if (globalMat === undefined) {
        // No physical material is bound to any target model: return an inactive no-op session.
        return {
          id: sessionId,
          effect: options.effect,
          granularity: options.granularity,
          active: false,
          windEnabled: false,
          async syncMaterialFromRegistry(): Promise<void> {},
          async update(): Promise<void> {},
          async stopWind(): Promise<void> {},
          async stop(): Promise<void> {},
          async inspectProgram(): Promise<MassDestructionSessionSnapshot> {
            return Object.freeze({
              id: sessionId,
              effect: options.effect,
              granularity: options.granularity,
              detachRatio: options.target.detachRatio,
              windSpeed: options.physics.windSpeed,
              efRating: getTornadoEfRating(options.physics.windSpeed),
              sweepSpeed: options.detachment.sweepSpeed,
              active: false,
              windEnabled: false,
              featureProgram: null,
            });
          },
          async destroyProgram(): Promise<void> {},
        };
      }
    } else if (options.target.modelIds !== undefined || eligibleIds.length < candidateModelIds.length) {
      activeModelIds = eligibleIds;
    }
  }

  const resolveActiveMaterial = (): DestructionMaterialSnapshot | undefined => {
    const sampleModelId =
      activeModelIds !== undefined && activeModelIds.length > 0
        ? activeModelIds[0]
        : candidateModelIds.length > 0
          ? candidateModelIds[0]
          : undefined;
    return world.materials.resolveMassMaterial(sampleModelId, options.target.materialFilter, currentMaterialId);
  };

  const initialMatSnap = resolveActiveMaterial();
  if (initialMatSnap === undefined) {
    return {
      id: sessionId,
      effect: options.effect,
      granularity: options.granularity,
      active: false,
      windEnabled: false,
      async syncMaterialFromRegistry(): Promise<void> {},
      async update(): Promise<void> {},
      async stopWind(): Promise<void> {},
      async stop(): Promise<void> {},
      async inspectProgram(): Promise<MassDestructionSessionSnapshot> {
        return Object.freeze({
          id: sessionId,
          effect: options.effect,
          granularity: options.granularity,
          detachRatio: options.target.detachRatio,
          windSpeed: options.physics.windSpeed,
          efRating: getTornadoEfRating(options.physics.windSpeed),
          sweepSpeed: options.detachment.sweepSpeed,
          active: false,
          windEnabled: false,
          featureProgram: null,
        });
      },
      async destroyProgram(): Promise<void> {},
    };
  }
  const initialMatDerived = deriveDestructionPhysics(initialMatSnap);
  const initialMaterialPhys: readonly [number, number, number, number] = [
    initialMatDerived.windBondFactor,
    initialMatSnap.properties.restitution,
    initialMatSnap.properties.friction,
    initialMatSnap.slot,
  ];
  const initialMaterialAero: readonly [number, number] = [
    initialMatDerived.densityTons,
    initialMatDerived.dragScale,
  ];
  const effectiveOptions: NormalizedMassDestructionOptions = {
    ...options,
    shatter: {
      ...options.shatter,
      gpuShardsPerPanel: explicitGpuShards
        ? options.shatter.gpuShardsPerPanel
        : initialMatDerived.gpuShardsPerPanel,
      shatterBurstScale: explicitBurstScale
        ? options.shatter.shatterBurstScale
        : initialMatDerived.shatterBurstScale,
      keepIntactPanelRatio: explicitKeepIntact
        ? options.shatter.keepIntactPanelRatio
        : initialMatDerived.intactRemnantRatio,
    },
  };

  let currentDetachRatio = options.target.detachRatio;
  let currentWindSpeed = options.physics.windSpeed;
  let currentGravityScale = options.physics.gravityScale;
  let currentSweepSpeed = options.detachment.sweepSpeed;
  let currentCenterOffset: readonly [number, number] = options.physics.centerOffset;
  let currentOrbitRadius = options.physics.orbitRadius;
  let currentOrbitSpeed = options.physics.orbitSpeed;
  let currentVortexRadius = options.physics.vortexRadius;
  let currentSwirlStrength = options.physics.swirlStrength;
  let currentUpwardLift = options.physics.upwardLift;
  let currentInwardPull = options.physics.inwardPull;
  let currentTurbulence = options.physics.turbulence;
  let currentStreamlineCount = options.streamlines.count;
  let explicitSpeedMin = options.streamlines.speedMin > 0 ? options.streamlines.speedMin : 0;
  let explicitSpeedMax = options.streamlines.speedMax > 0 ? options.streamlines.speedMax : 0;
  let programHandle: FeatureTransformProgramHandle | undefined;
  let uniforms: MassDestructionUniformValues | undefined;
  let waveTimer: ReturnType<typeof setInterval> | undefined;
  let waveInFlight = false;
  let wavesRun = 0;
  let fieldOwned = false;
  const startTimeMs = performance.now();

  if (usesGpuFeature) {
    uniforms = buildMassDestructionUniforms(effectiveOptions, true, initialMaterialPhys, initialMaterialAero);
    programHandle = await models.createFeatureTransformProgram({
      id: sessionId,
      mode: 'stateful',
      stateVec4s: 4,
      fixedStepSeconds: 1 / 60,
      maxSubSteps: 4,
      maxDeltaSeconds: 0.05,
      autoSleep: true,
      wakeOnUniformChange: true,
      boundsPolicy: 'refit',
      ...(options.originEcef === undefined ? {} : { originEcef: options.originEcef }),
      ...(activeModelIds === undefined ? {} : { modelIds: activeModelIds }),
      uniforms: MASS_DESTRUCTION_UNIFORM_SCHEMA,
      initialUniforms: uniforms as unknown as Record<string, readonly number[]>,
      helpersWgsl: MASS_DESTRUCTION_HELPERS_WGSL,
      initWgsl: MASS_DESTRUCTION_INIT_WGSL,
      wgsl: MASS_DESTRUCTION_STEP_WGSL,
      enabled: true,
    });
  }

  const pushPrimitiveField = async (elapsedSec: number): Promise<void> => {
    if (!usesPrimitive || !windEnabled) {
      return;
    }
    if (options.effect === 'blast') {
      if (fieldOwned) {
        return;
      }
      fieldOwned = true;
      await world.setField({
        id: options.fieldId,
        kind: 'radialBlast',
        center: options.target.volumeCenter,
        centerSpace: 'anchorRelative',
        radius: Math.max(options.target.volumeRadius * 2.2, 160),
        strength: options.physics.blastImpulse,
        upwardLift: Math.max(8, options.physics.blastImpulse * 0.35),
        angularStrength: 0.9,
        falloff: 'smoothstep',
        oneShot: true,
      });
      return;
    }
    const [fx, fy] = computeTornadoContactPoint(elapsedSec, {
      ...options,
      detachment: { ...options.detachment, sweepSpeed: currentSweepSpeed },
      physics: {
        ...options.physics,
        centerOffset: currentCenterOffset,
        orbitRadius: currentOrbitRadius,
        orbitSpeed: currentOrbitSpeed,
        vortexRadius: currentVortexRadius,
      },
    });
    fieldOwned = true;
    await world.setField({
      id: options.fieldId,
      kind: 'vortex',
      center: [fx, fy, options.physics.groundHeight],
      centerSpace: 'anchorRelative',
      axis: [0, 0, 1],
      radius: currentVortexRadius,
      height: options.physics.roofCeiling,
      strength: currentSwirlStrength,
      upwardLift: currentUpwardLift,
      inwardPull: currentInwardPull,
      turbulence: currentTurbulence,
      angularStrength: 1.0,
      falloff: 'smoothstep',
      oneShot: false,
    });
  };

  const runPrimitiveWave = async (): Promise<void> => {
    if (!active || !windEnabled || !usesPrimitive || waveInFlight) {
      return;
    }
    waveInFlight = true;
    try {
      const elapsedSec = (performance.now() - startTimeMs) * 0.001;
      await pushPrimitiveField(elapsedSec);
      if (!active || !windEnabled || wavesRun >= options.shatter.maxWaves) {
        return;
      }
      if (options.shatter.shatterRatio <= 0.001) {
        return;
      }
      // Respect hard shard budget in hybrid mode so local triangle slicing never starves 240 FPS.
      const snap = await world.inspect().catch(() => undefined);
      if (!active || !windEnabled) {
        return;
      }
      if (snap !== undefined && snap.totalPieces >= options.shatter.maxActiveShards) {
        return;
      }

      wavesRun++;
      const [fx, fy, stripZ] = computeTornadoContactPoint(elapsedSec, {
        ...options,
        detachment: { ...options.detachment, sweepSpeed: currentSweepSpeed },
        physics: {
          ...options.physics,
          centerOffset: currentCenterOffset,
          orbitRadius: currentOrbitRadius,
          orbitSpeed: currentOrbitSpeed,
          vortexRadius: currentVortexRadius,
        },
      });
      const bandZ = options.effect === 'blast' ? options.target.volumeCenter[2] : stripZ;
      const effectiveRatio =
        options.granularity === 'primitive'
          ? Math.max(0.05, currentDetachRatio)
          : Math.max(0.05, Math.min(currentDetachRatio, options.shatter.shatterRatio));
      const waveTargets =
        options.granularity === 'primitive'
          ? Math.max(1, Math.min(12, Math.round(options.shatter.targetsPerWave * 2)))
          : options.shatter.targetsPerWave;

      const waveMat = resolveActiveMaterial();
      if (waveMat === undefined) {
        return;
      }
      await world.fractureVolume({
        query: {
          shape: options.effect === 'blast' ? 'sphere' : 'cylinder',
          center: options.effect === 'blast' ? options.target.volumeCenter : [fx, fy, bandZ],
          centerSpace: 'anchorRelative',
          radius:
            options.effect === 'blast'
              ? Math.max(24, options.target.volumeRadius * 0.45)
              : Math.max(22, options.detachment.stripRadius * 0.9),
          ...(options.effect === 'blast'
            ? {}
            : { height: Math.max(32, options.detachment.stripBandHeight * 0.65) }),
          ...(activeModelIds === undefined ? {} : { modelIds: activeModelIds }),
          materialFilter:
            options.target.materialFilter === 'opaque' ? 'solid' : options.target.materialFilter,
          destructionRatio: effectiveRatio,
          maxTargets: waveTargets,
          excludeDestroyed: true,
        },
        fracture: {
          pattern: 'auto',
          ...(currentMaterialId === undefined ? {} : { material: waveMat.id }),
          pieceCount: 10,
          fractureDensity: options.shatter.shatterDensity,
          impulse: options.effect === 'blast' ? Math.min(40, options.physics.blastImpulse * 0.75) : 7,
          angularImpulse: 10,
          maxFractureLevel: 2,
        },
      });
    } catch (error: unknown) {
      if (active) {
        console.warn('[MapZeta MassDestructionPreset] primitive wave failed:', error);
      }
    } finally {
      waveInFlight = false;
    }
  };

  if (usesPrimitive) {
    void runPrimitiveWave();
    if (options.effect === 'tornado') {
      waveTimer = setInterval(() => {
        void runPrimitiveWave();
      }, options.shatter.waveIntervalMs);
    }
  }

  const stopWaveTimerAndField = async (): Promise<void> => {
    if (waveTimer !== undefined) {
      clearInterval(waveTimer);
      waveTimer = undefined;
    }
    if (fieldOwned) {
      fieldOwned = false;
      await world.removeField(options.fieldId).catch(() => undefined);
    }
  };

  const session: InternalMassDestructionSession = {
    id: sessionId,
    effect: options.effect,
    granularity: options.granularity,
    get active(): boolean {
      return active;
    },
    get windEnabled(): boolean {
      return windEnabled;
    },
    async syncMaterialFromRegistry(): Promise<void> {
      if (programHandle === undefined || programHandle.destroyed || uniforms === undefined) {
        return;
      }
      const matSnap = resolveActiveMaterial();
      if (matSnap === undefined) {
        await session.destroyProgram();
        return;
      }
      const matDerived = deriveDestructionPhysics(matSnap);
      const syncPatch: MassDestructionRuntimePatch = {
        materialBondFactor: matDerived.windBondFactor,
        materialRestitution: matSnap.properties.restitution,
        materialFriction: matSnap.properties.friction,
        materialSlot: matSnap.slot,
        materialDensityTons: matDerived.densityTons,
        materialDragScale: matDerived.dragScale,
        ...(explicitGpuShards ? {} : { gpuShardsPerPanel: matDerived.gpuShardsPerPanel }),
        ...(explicitBurstScale ? {} : { shatterBurstScale: matDerived.shatterBurstScale }),
        ...(explicitKeepIntact ? {} : { keepIntactPanelRatio: matDerived.intactRemnantRatio }),
      };
      uniforms = patchMassDestructionUniforms(uniforms, options.effect, syncPatch, currentStreamlineCount);
      await programHandle.setUniforms(uniforms as unknown as Record<string, readonly number[]>);
    },
    async update(patch: MassDestructionRuntimePatch): Promise<void> {
      const normalized = readMassDestructionRuntimePatch(patch);
      if (normalized.gpuShardsPerPanel !== undefined) {
        explicitGpuShards = true;
      }
      if (normalized.shatterBurstScale !== undefined) {
        explicitBurstScale = true;
      }
      if (normalized.keepIntactPanelRatio !== undefined) {
        explicitKeepIntact = true;
      }
      if (normalized.windEnabled !== undefined) {
        windEnabled = normalized.windEnabled;
      }
      if (normalized.detachRatio !== undefined) {
        currentDetachRatio = normalized.detachRatio;
      }
      if (normalized.gravityScale !== undefined) {
        currentGravityScale = normalized.gravityScale;
      }
      if (normalized.centerOffset !== undefined) {
        currentCenterOffset = normalized.centerOffset;
      }
      if (normalized.orbitRadius !== undefined) {
        currentOrbitRadius = normalized.orbitRadius;
      }
      if (normalized.vortexRadius !== undefined) {
        currentVortexRadius = normalized.vortexRadius;
      }
      if (normalized.streamlineCount !== undefined && normalized.streamlineCount > 0) {
        currentStreamlineCount = normalized.streamlineCount;
      }
      if (normalized.streamlineSpeedMin !== undefined) {
        explicitSpeedMin = normalized.streamlineSpeedMin;
      }
      if (normalized.streamlineSpeedMax !== undefined) {
        explicitSpeedMax = normalized.streamlineSpeedMax;
      }
      let effectivePatch: MassDestructionRuntimePatch = normalized;
      if (normalized.materialId !== undefined) {
        currentMaterialId = normalized.materialId;
        const matSnap = resolveActiveMaterial();
        if (matSnap !== undefined) {
          const matDerived = deriveDestructionPhysics(matSnap);
          effectivePatch = {
            ...effectivePatch,
            materialBondFactor: normalized.materialBondFactor ?? matDerived.windBondFactor,
            materialRestitution: normalized.materialRestitution ?? matSnap.properties.restitution,
            materialFriction: normalized.materialFriction ?? matSnap.properties.friction,
            materialSlot: normalized.materialSlot ?? matSnap.slot,
            materialDensityTons: normalized.materialDensityTons ?? matDerived.densityTons,
            materialDragScale: normalized.materialDragScale ?? matDerived.dragScale,
            ...(normalized.gpuShardsPerPanel !== undefined || explicitGpuShards
              ? {}
              : { gpuShardsPerPanel: matDerived.gpuShardsPerPanel }),
            ...(normalized.shatterBurstScale !== undefined || explicitBurstScale
              ? {}
              : { shatterBurstScale: matDerived.shatterBurstScale }),
            ...(normalized.keepIntactPanelRatio !== undefined || explicitKeepIntact
              ? {}
              : { keepIntactPanelRatio: matDerived.intactRemnantRatio }),
          };
        }
      }
      if (normalized.windSpeed !== undefined) {
        currentWindSpeed = normalized.windSpeed;
        const derived = deriveTornadoPhysicsFromWindSpeed(currentWindSpeed, currentGravityScale);
        currentSwirlStrength = normalized.swirlStrength ?? derived.swirlStrength;
        currentUpwardLift = normalized.upwardLift ?? derived.upwardLift;
        currentInwardPull = normalized.inwardPull ?? derived.inwardPull;
        currentTurbulence = normalized.turbulence ?? derived.turbulence;
        currentSweepSpeed = normalized.sweepSpeed ?? derived.sweepSpeed;
        currentOrbitSpeed = normalized.orbitSpeed ?? derived.orbitSpeed;
        effectivePatch = {
          ...effectivePatch,
          swirlStrength: currentSwirlStrength,
          upwardLift: currentUpwardLift,
          inwardPull: currentInwardPull,
          turbulence: currentTurbulence,
          sweepSpeed: currentSweepSpeed,
          orbitSpeed: currentOrbitSpeed,
          windThreshold: normalized.windThreshold ?? derived.windThreshold,
          ...(explicitSpeedMin > 0 ? {} : { streamlineSpeedMin: 0 }),
          ...(explicitSpeedMax > 0 ? {} : { streamlineSpeedMax: 0 }),
        };
      } else {
        if (normalized.sweepSpeed !== undefined) {
          currentSweepSpeed = normalized.sweepSpeed;
        }
        if (normalized.orbitSpeed !== undefined) {
          currentOrbitSpeed = normalized.orbitSpeed;
        }
        if (normalized.swirlStrength !== undefined) {
          currentSwirlStrength = normalized.swirlStrength;
        }
        if (normalized.upwardLift !== undefined) {
          currentUpwardLift = normalized.upwardLift;
        }
        if (normalized.inwardPull !== undefined) {
          currentInwardPull = normalized.inwardPull;
        }
        if (normalized.turbulence !== undefined) {
          currentTurbulence = normalized.turbulence;
        }
      }
      if (programHandle !== undefined && !programHandle.destroyed && uniforms !== undefined) {
        uniforms = patchMassDestructionUniforms(
          uniforms,
          options.effect,
          effectivePatch,
          currentStreamlineCount
        );
        await programHandle.setUniforms(uniforms as unknown as Record<string, readonly number[]>);
      }
      if (normalized.windEnabled === false) {
        await stopWaveTimerAndField();
      } else if (usesPrimitive && windEnabled) {
        const elapsedSec = (performance.now() - startTimeMs) * 0.001;
        await pushPrimitiveField(elapsedSec).catch(() => undefined);
      }
    },
    async stopWind(): Promise<void> {
      if (!windEnabled) {
        return;
      }
      windEnabled = false;
      await stopWaveTimerAndField();
      if (programHandle !== undefined && !programHandle.destroyed && uniforms !== undefined) {
        uniforms = patchMassDestructionUniforms(uniforms, options.effect, { windEnabled: false });
        await programHandle.setUniforms(uniforms as unknown as Record<string, readonly number[]>);
      }
    },
    async stop(): Promise<void> {
      if (!active) {
        return;
      }
      active = false;
      await session.stopWind();
    },
    async inspectProgram(): Promise<MassDestructionSessionSnapshot> {
      const snap =
        programHandle !== undefined && !programHandle.destroyed
          ? await programHandle.inspect().catch(() => null)
          : null;
      return Object.freeze({
        id: sessionId,
        effect: options.effect,
        granularity: options.granularity,
        detachRatio: currentDetachRatio,
        windSpeed: currentWindSpeed,
        efRating: getTornadoEfRating(currentWindSpeed),
        sweepSpeed: currentSweepSpeed,
        active,
        windEnabled,
        featureProgram: snap,
      });
    },
    async destroyProgram(): Promise<void> {
      active = false;
      windEnabled = false;
      await stopWaveTimerAndField();
      if (programHandle !== undefined && !programHandle.destroyed) {
        const handle = programHandle;
        programHandle = undefined;
        await handle.destroy().catch(() => undefined);
      }
    },
  };

  return session;
}
