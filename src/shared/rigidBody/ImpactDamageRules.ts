import { RB_STATIC_SLOT } from '../protocol/RigidBodyProtocol.js';
import type { RbImpactOut, RbVec3 } from '../protocol/RigidBodyProtocol.js';
import { DEFAULT_IMPACT_FRACTURE_CONFIG, type NormalizedImpactFractureConfig } from '../fields/FieldTypes.js';
import {
  getDestructionMaterialPreset,
  type ResolvedDestructionMaterial,
} from '../destruction/DestructionMaterialPresets.js';
import type { ResolvedSliceMaterialParams } from '../destruction/DestructionMaterialProtocol.js';

export interface ImpactPieceMetadata {
  readonly globalPieceIndex: number;
  readonly modelId: number;
  readonly fractureId: number;
  readonly fractureLevel: number;
  readonly translucent: boolean;
  /** Resolved physical material ID (scales impact toughness, e.g. stainlessSteel resists shattering). */
  readonly material?: ResolvedDestructionMaterial | undefined;
  /** Full creation-time material snapshot decoupling impact toughness from render opacity. */
  readonly resolvedMaterial?: ResolvedSliceMaterialParams | undefined;
  /** Explicit per-piece secondary fracture gate (honors material overrides.allowSecondaryFracture). */
  readonly allowSecondaryFracture?: boolean | undefined;
  /** Monotonic creation timestamp in milliseconds (`performance.now()`) used to suppress newborn air-shatter. */
  readonly bornAtMs?: number | undefined;
}

const NEWBORN_DYNAMIC_GRACE_MS = 260;

export interface AutoFractureCandidate {
  readonly piece: ImpactPieceMetadata;
  readonly impulse: number;
  readonly closingSpeed: number;
  readonly impactPointSim: RbVec3;
}

/**
 * Bounded, cooldown-guarded scheduler that selects high-energy rigid-body collision partners for
 * automatic secondary fracturing without allowing runaway chain-reaction storms to starve workers.
 */
export class ImpactAutoFractureScheduler {
  private _config: NormalizedImpactFractureConfig;
  private _inFlightCount = 0;
  private readonly _inFlightPieces = new Set<number>();
  private readonly _cooldownUntilMs = new Map<number, number>();
  private readonly _recentTriggerTimestamps: number[] = [];

  constructor(config: NormalizedImpactFractureConfig = DEFAULT_IMPACT_FRACTURE_CONFIG) {
    this._config = config;
  }

  get config(): NormalizedImpactFractureConfig {
    return this._config;
  }

  setConfig(config: NormalizedImpactFractureConfig): void {
    this._config = config;
  }

  get inFlightCount(): number {
    return this._inFlightCount;
  }

  /**
   * Filter a batch of post-solve collision records and return at most the remaining concurrent /
   * per-second budget of highest-impulse candidates eligible for automatic secondary fracture.
   */
  selectCandidates(
    impacts: readonly RbImpactOut[],
    getPiece: (slot: number) => ImpactPieceMetadata | undefined,
    currentTotalPieces: number,
    nowMs: number
  ): AutoFractureCandidate[] {
    const cfg = this._config;
    if (!cfg.enabled || impacts.length === 0 || currentTotalPieces >= cfg.maxTotalPiecesBudget) {
      return [];
    }

    // Expire trigger timestamps older than 1 second.
    while (this._recentTriggerTimestamps.length > 0 && nowMs - this._recentTriggerTimestamps[0]! > 1000) {
      this._recentTriggerTimestamps.shift();
    }

    const slotsByConcurrency = Math.max(0, cfg.maxConcurrentJobs - this._inFlightCount);
    const slotsByRate = Math.max(0, cfg.maxTriggersPerSecond - this._recentTriggerTimestamps.length);
    const maxSelect = Math.min(slotsByConcurrency, slotsByRate);
    if (maxSelect === 0) {
      return [];
    }

    // Deduplicate per piece slot keeping the strongest impact from this step.
    const bestBySlot = new Map<number, AutoFractureCandidate>();
    const consider = (slot: number, otherSlot: number, impact: RbImpactOut): void => {
      if (slot === RB_STATIC_SLOT || this._inFlightPieces.has(slot)) {
        return;
      }
      const cooldownUntil = this._cooldownUntilMs.get(slot);
      if (cooldownUntil !== undefined && nowMs < cooldownUntil) {
        return;
      }
      const piece = getPiece(slot);
      if (piece === undefined || piece.fractureLevel >= cfg.maxAutoFractureLevel) {
        return;
      }
      if (
        piece.allowSecondaryFracture === false ||
        (piece.resolvedMaterial !== undefined && !piece.resolvedMaterial.allowSecondaryFracture)
      ) {
        return;
      }
      // Suppress premature mid-air self-shattering between newborn dynamic shards while still
      // permitting genuine high-speed impacts against the ground or static building proxies.
      if (
        otherSlot !== RB_STATIC_SLOT &&
        piece.bornAtMs !== undefined &&
        nowMs - piece.bornAtMs < NEWBORN_DYNAMIC_GRACE_MS
      ) {
        return;
      }
      // Decouple physical impact toughness from render opacity when a resolved material snapshot is present.
      let threshold: number;
      if (piece.resolvedMaterial !== undefined) {
        const isRadial = piece.resolvedMaterial.fractureType === 'radial';
        const globalScale = isRadial
          ? cfg.glassMinImpulse / DEFAULT_IMPACT_FRACTURE_CONFIG.glassMinImpulse
          : cfg.solidMinImpulse / DEFAULT_IMPACT_FRACTURE_CONFIG.solidMinImpulse;
        threshold = piece.resolvedMaterial.impactBreakImpulse * globalScale;
      } else {
        const baseThreshold = piece.translucent ? cfg.glassMinImpulse : cfg.solidMinImpulse;
        const matMul =
          piece.material === undefined
            ? 1.0
            : getDestructionMaterialPreset(piece.material).impactThresholdMultiplier;
        threshold = baseThreshold * matMul;
      }
      if (impact.impulse < threshold || impact.closingSpeed < cfg.minClosingSpeed) {
        return;
      }
      const existing = bestBySlot.get(slot);
      if (existing === undefined || impact.impulse > existing.impulse) {
        bestBySlot.set(slot, {
          piece,
          impulse: impact.impulse,
          closingSpeed: impact.closingSpeed,
          impactPointSim: [impact.point[0], impact.point[1], impact.point[2]],
        });
      }
    };

    for (let i = 0; i < impacts.length; i++) {
      const impact = impacts[i]!;
      // Sibling shards born from the same fracture event must not auto-shatter each other in mid-air.
      if (impact.slotA !== RB_STATIC_SLOT && impact.slotB !== RB_STATIC_SLOT) {
        const pieceA = getPiece(impact.slotA);
        const pieceB = getPiece(impact.slotB);
        if (pieceA !== undefined && pieceB !== undefined && pieceA.fractureId === pieceB.fractureId) {
          continue;
        }
      }
      consider(impact.slotA, impact.slotB, impact);
      consider(impact.slotB, impact.slotA, impact);
    }

    if (bestBySlot.size === 0) {
      return [];
    }

    const sorted = Array.from(bestBySlot.values()).sort((a, b) => b.impulse - a.impulse);
    const selected = sorted.slice(0, maxSelect);

    for (let i = 0; i < selected.length; i++) {
      const slot = selected[i]!.piece.globalPieceIndex;
      this._inFlightPieces.add(slot);
      this._inFlightCount++;
      this._cooldownUntilMs.set(slot, nowMs + cfg.cooldownMs);
      this._recentTriggerTimestamps.push(nowMs);
    }

    return selected;
  }

  /** Mark an automatic secondary fracture job finished (success, cancellation, or error). */
  completeJob(pieceSlot: number): void {
    if (this._inFlightPieces.delete(pieceSlot)) {
      this._inFlightCount = Math.max(0, this._inFlightCount - 1);
    }
  }

  /** Clear all cooldown and rate-limit records when the fracture runtime resets. */
  reset(): void {
    this._inFlightPieces.clear();
    this._inFlightCount = 0;
    this._cooldownUntilMs.clear();
    this._recentTriggerTimestamps.length = 0;
  }
}
