import assert from 'node:assert/strict';
import { Matrix4, Cartesian3, Matrix3 } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';
import {
  TemporalRigidState,
  TemporalSurfaceState,
} from '../../src/render/features/temporalReconstruction/TemporalSurfaceState.js';

/** Actual temporal capture/accepted-settlement allocation isolation;not a renderer or a substitute for motion pixel gates. */
export class TemporalMatrixAllocation {
  private readonly _owner = new TemporalSurfaceState();
  private readonly _camera = new Camera(2560, 1440, {});
  private readonly _records: { state: TemporalRigidState; world: Matrix4 }[] = [];
  private readonly _history = {
    id: 1,
    serial: 0,
    valid: false,
    previousRelativeViewProjection: this._camera.frameView.relativeViewProjection,
    previousCameraHigh: this._camera.frameView.positionHigh,
    previousCameraLow: this._camera.frameView.positionLow,
    currentRelativeViewProjection: this._camera.frameView.relativeViewProjection,
    currentCameraHigh: this._camera.frameView.positionHigh,
    currentCameraLow: this._camera.frameView.positionLow,
    currentJitter: new Float64Array(2),
  };
  /**
   * @param count Fixed number of affine ECEF poses,created before sampling.
   * @throws Actual core construction errors;no arithmetic algorithm is copied into this diagnostic.
   */
  constructor(count: number) {
    for (let i = 0; i < count; i++) {
      this._records.push({
        state: new TemporalRigidState(),
        world: Matrix4.fromRotationTranslation(
          Matrix3.fromRotationZ((i + 0.125) / 17),
          new Cartesian3(6378137.125, i + 0.25, 65536.125)
        ),
      });
    }
  }
  /**
   * @param frames Fixed number of actual capture/accepted-settlement transactions.
   * @returns No value;only the actual production ledger and its fixed workspaces perform pose mathematics.
   * @throws Actual production/core state errors.
   */
  run(frames: number): void {
    for (let frame = 0; frame < frames; frame++) {
      this._owner.beginFrame(this._history.serial, 1);
      for (let i = 0; i < this._records.length; i++) {
        const row = this._records[i]!;
        this._owner.captureRigid(row.state, row.world, this._history);
      }
      this._owner.settleFrame(true, ++this._history.serial);
      this._history.valid = true;
    }
  }
  /**
   * @returns Actual pose count checked bit-for-bit against independent ordinary core result containers.
   * @throws AssertionError on any of16 Float64 components,including signed zeros,or accepted pose mismatches.
   */
  verify(): number {
    for (const row of this._records) {
      const expected = Matrix4.multiply(
        this._camera.frameView.relativeViewProjection,
        Matrix4.setTranslation(row.world, Cartesian3.ZERO, new Matrix4()),
        new Matrix4()
      );
      assert.deepEqual(Array.from(row.state.values.previousLinearViewProjection), Array.from(expected));
      assert.equal(Matrix4.equals(row.world, row.state.previousWorld), true);
    }
    return this._records.length;
  }
}
