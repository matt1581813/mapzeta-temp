// Adapted from CesiumJS temporal MotionVector/ReactiveMask stages (Apache-2.0).
// Exact source and original specifications: artifacts/migration/temporalSurface/reference/manifest.json.
import { Cartesian3, Matrix4 } from '@cesium/core';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';

/** Numeric predecessor port; TemporalHistory owns the actual accepted storage and Camera capture. */
export interface TemporalPoseHistory {
  readonly id: number;
  readonly serial: number;
  readonly valid: boolean;
  readonly previousRelativeViewProjection: Matrix4;
  readonly previousCameraHigh: ArrayLike<number>;
  readonly previousCameraLow: ArrayLike<number>;
  readonly currentRelativeViewProjection: Matrix4;
  readonly currentCameraHigh: ArrayLike<number>;
  readonly currentCameraLow: ArrayLike<number>;
  readonly currentJitter: ArrayLike<number>;
}
/** Tile-local OR of every participating material batch's change in this transaction. No resource references. */
export class TemporalTileState {
  reactiveOwner = -1;
  reactiveFrame = -1;
}
/** One batch's accepted publication identities, independent of its prepared static/rigid material capability.
 * Tokens must not own commands or GPU resources; an undefined material keeps the original local history rejection.
 */
export class TemporalMaterialState {
  historyId = -1;
  serial = -1;
  queuedOwner = -1;
  queuedFrame = -1;
  geometry: object | undefined;
  material: object | undefined;
  composition: object | undefined;
  candidateGeometry: object | undefined;
  candidateMaterial: object | undefined;
  candidateComposition: object | undefined;
  /**
   * @param tile Shared actual tile continuity,so a changed lower batch also rejects unchanged upper batches.
   */
  constructor(readonly tile: TemporalTileState) {}
}
/** Fixed group-3 values; current raster projection remains in the existing model/terrain uniform. */
export interface TemporalDrawValues {
  readonly previousLinearViewProjection: Float64Array<ArrayBuffer>;
  readonly previousRelativeViewProjection: Float64Array<ArrayBuffer>;
  readonly previousAnchorHigh: number[];
  readonly previousAnchorLow: number[];
  readonly previousCameraHigh: Float64Array<ArrayBuffer>;
  readonly previousCameraLow: Float64Array<ArrayBuffer>;
  /** xy=current UV jitter,z=accepted surface validity,w=1 for rigid expected previous depth,0 for terrain. */
  readonly parameters: Float64Array<ArrayBuffer>;
}
/** One admitted rigid body or static terrain publication's fixed pose workspace; accepted state contains no draw/GPU handles. */
export class TemporalRigidState {
  readonly previousWorld = new Matrix4();
  readonly candidateWorld = new Matrix4();
  readonly values: TemporalDrawValues = {
    previousLinearViewProjection: new Float64Array(16),
    previousRelativeViewProjection: new Float64Array(16),
    previousAnchorHigh: [0, 0, 0, 0],
    previousAnchorLow: [0, 0, 0, 0],
    previousCameraHigh: new Float64Array(4),
    previousCameraLow: new Float64Array(4),
    parameters: new Float64Array(4),
  };
  historyId = -1;
  serial = -1;
  queuedOwner = -1;
  queuedFrame = -1;
}
let nextLedger = 0;

/** Accepted-submit pose and tile-change ledger. Scene owns this execution state; all numeric operations use canonical core mathematics. */
export class TemporalSurfaceState {
  private readonly _id = ++nextLedger;
  private readonly _materials: TemporalMaterialState[] = [];
  private readonly _rigids: TemporalRigidState[] = [];
  private readonly _linear = new Matrix4();
  private _frame = 0;
  private _serial = 0;
  private _historyId = -1;
  /** Actual pending materials,exposed only to finite diagnostics/tests. */
  get participantCount(): number {
    return this._materials.length;
  }
  /** Actual pending rigid poses,not a retained scene traversal or an unbounded history. */
  get rigidCount(): number {
    return this._rigids.length;
  }

  /**
   * @param serial Last accepted history serial.
   * @param historyId Actual physical extent/history owner identity.
   * @returns No value; starts a new finite transaction without consuming changes.
   */
  beginFrame(serial: number, historyId: number): void {
    this._frame++;
    this._serial = serial;
    this._historyId = historyId;
    this._materials.length = 0;
    this._rigids.length = 0;
  }
  /** Capture local changes using resource-free publication tokens.
   * @param record Material participant sharing its tile's conservative reactive state.
   * @param geometry Actual complete geometry-publication identity.
   * @param material Prepared material identity,or undefined for unproven/dynamic content.
   * @param composition Complete ordered tile-composition identity,including disappeared tail batches.
   * @returns True if this tile must reject predecessor samples; no change is consumed until accepted settlement.
   */
  captureSurface(
    record: TemporalMaterialState,
    geometry: object,
    material: object | undefined,
    composition?: object
  ): boolean {
    // A replacement ledger can have the same local frame number. Include its identity so it still owns and settles the new capture.
    if (record.queuedOwner !== this._id || record.queuedFrame !== this._frame) {
      record.queuedOwner = this._id;
      record.queuedFrame = this._frame;
      this._materials.push(record);
    }
    if (
      material === undefined ||
      record.historyId !== this._historyId ||
      record.serial !== this._serial ||
      record.geometry !== geometry ||
      record.material !== material ||
      record.composition !== composition
    ) {
      record.tile.reactiveOwner = this._id;
      record.tile.reactiveFrame = this._frame;
    }
    record.candidateGeometry = geometry;
    record.candidateMaterial = material;
    record.candidateComposition = composition;
    return record.tile.reactiveOwner === this._id && record.tile.reactiveFrame === this._frame;
  }
  /** Prepare previous-pose values using actual accepted Camera halves and a separate model anchor.
   * Modification: Codex,2026-10-31;write the canonical core product directly into the existing Float64 output,avoiding a boxed Matrix4 result and its copy.
   * @param record Participant-owned matrices/arrays,never a previous FrameView loan.
   * @param world Current Float64 local-to-ECEF matrix; translation remains split before GPU narrowing.
   * @param history Actual accepted/current numeric history owner.
   * @param surfaceValid Optional local geometry/material/visibility proof. False rejects this surface without resetting unrelated pixels.
   * @param rigid True selects expected previous rigid depth; terrain selects its explicit static-surface kind in the fragment.
   * @returns Whether this exact participant has a usable accepted predecessor.
   */
  captureRigid(
    record: TemporalRigidState,
    world: Matrix4,
    history: TemporalPoseHistory,
    surfaceValid = true,
    rigid = true
  ): boolean {
    const valid =
      surfaceValid && history.valid && record.historyId === history.id && record.serial === history.serial;
    const previous = valid ? record.previousWorld : world;
    const view = valid ? history.previousRelativeViewProjection : history.currentRelativeViewProjection;
    const high = valid ? history.previousCameraHigh : history.currentCameraHigh;
    const low = valid ? history.previousCameraLow : history.currentCameraLow;
    const values = record.values;
    Matrix4.setTranslation(previous, Cartesian3.ZERO, this._linear);
    // Core.multiply reads/writes16 numeric indices only;this private result uses that contract,
    // not Matrix4 instance methods. Float64 storage preserves the original arithmetic and high/low path.
    Matrix4.multiply(view, this._linear, values.previousLinearViewProjection as unknown as Matrix4);
    for (let i = 0; i < 16; i++) {
      values.previousRelativeViewProjection[i] = view[i]!;
    }
    encodePositionHighLow(
      previous[12]!,
      previous[13]!,
      previous[14]!,
      values.previousAnchorHigh,
      values.previousAnchorLow
    );
    for (let i = 0; i < 3; i++) {
      values.previousCameraHigh[i] = high[i]!;
      values.previousCameraLow[i] = low[i]!;
    }
    values.parameters[0] = history.currentJitter[0]!;
    values.parameters[1] = history.currentJitter[1]!;
    values.parameters[2] = valid ? 1 : 0;
    values.parameters[3] = rigid ? 1 : 0;
    Matrix4.clone(world, record.candidateWorld);
    // One geometry can contribute more than once to the existing pass. Commit its pose once; discarded frames do not enter its predecessor set.
    if (record.queuedOwner !== this._id || record.queuedFrame !== this._frame) {
      record.queuedOwner = this._id;
      record.queuedFrame = this._frame;
      this._rigids.push(record);
    }
    return valid;
  }
  /** Publish only participants encoded in a natively accepted submission.
   * @param submitted Actual Backend serial advancement,including an observer error after queue acceptance.
   * @param serial Accepted history serial after the history owner settles.
   * @returns No value; discarded changes and poses repeat next frame,and all pending references are dropped.
   */
  settleFrame(submitted: boolean, serial: number): void {
    if (submitted) {
      for (const record of this._materials) {
        record.historyId = this._historyId;
        record.serial = serial;
        record.geometry = record.candidateGeometry;
        record.material = record.candidateMaterial;
        record.composition = record.candidateComposition;
      }
      for (const record of this._rigids) {
        Matrix4.clone(record.candidateWorld, record.previousWorld);
        record.historyId = this._historyId;
        record.serial = serial;
      }
    }
    this._materials.length = 0;
    this._rigids.length = 0;
  }
}
