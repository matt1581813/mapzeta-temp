// Original projected solar region from accepted Cesium NaturalEnvironment (Apache-2.0).
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SolarView } from '../../environment/celestial/SolarViewState.js';

/** Reusable top-left solar region. Actual view/celestial revisions decide when its owner calls update. */
export class SolarBloomRegion {
  readonly center = [0, 0];
  radius = 0;
  /** Project the original solid disk direction and15xlocal radius into the real destination.
   * @param view Actual admitted Camera matrices, borrowed without snapshot/inverse recapture.
   * @param solar Current physical solar angular radius/direction, prepared by the actual Sun owner.
   * @param width Actual source width.
   * @param height Actual source height.
   * @param haloScale Radius multiplier relative to the scaled disk. Only larger halos expand the envelope.
   * @returns No value; the same center/radius storage is rewritten, with no validation or allocation.
   */
  update(view: FrameView, solar: SolarView, width: number, height: number, haloScale = 1): void {
    const direction = solar.values.directionCosRadius;
    const v = view.viewMatrix;
    const p = view.projection;
    const x = v[0]! * direction[0]! + v[4]! * direction[1]! + v[8]! * direction[2]!;
    const y = v[1]! * direction[0]! + v[5]! * direction[1]! + v[9]! * direction[2]!;
    const z = v[2]! * direction[0]! + v[6]! * direction[1]! + v[10]! * direction[2]!;
    // Original z>=0 has zero radius and takes the direct input. Avoid its unused division by zero/invalid center before the existing bypass.
    if (z >= 0) {
      this.center[0] = 0;
      this.center[1] = 0;
      this.radius = 0;
      return;
    }
    this.center[0] = (((p[0]! * x) / -z - p[8]! + 1) * width) / 2;
    this.center[1] = ((1 - ((p[5]! * y) / -z - p[9]!)) * height) / 2;
    this.radius = Math.tan(solar.angularRadius) * p[5]! * height * 15 * Math.max(1, haloScale);
  }
}
