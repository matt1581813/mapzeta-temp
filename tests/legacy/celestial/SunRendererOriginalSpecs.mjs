// Original CPU numeric/culling assertions; real MapZeta owners, Apache-2.0.
import {Cartesian3,Matrix3,Matrix4,Ellipsoid,PerspectiveFrustum,PerspectiveOffCenterFrustum,Math as CesiumMath} from "@cesium/core";
import {ViewDepthState} from "../../../src/render/scene/ViewDepthState.js";
import {SolarViewState} from "../../../src/render/features/environment/celestial/SolarViewState.js";
import {LunarViewState} from "../../../src/render/features/environment/celestial/LunarViewState.js";
import {isSolarDiskOutsideView,isLunarDiskOutsideView} from "../../../src/render/features/environment/celestial/isCelestialBodyOutsideView.js";
/** Creates a real CPU projection snapshot without fake GPU objects.
 * @param {number} offset Horizontal off-centre offset at near=1.
 * @param {Matrix4} viewMatrix Real world-to-eye transformation.
 * @returns {WebGPUSceneDepthSnapshot} Frozen projection/view contract.
 * @private
 */
function _view(offset = 0, viewMatrix = Matrix4.IDENTITY) {
  return new ViewDepthState().prepare({
    frustum: new PerspectiveOffCenterFrustum({
      left: -1 + offset,
      right: 1 + offset,
      top: 1,
      bottom: -1,
      near: 1,
      far: 1e12,
    }),
    viewMatrix,
    viewport: { x: 0, y: 0, width: 64, height: 64 },
  });
}

describe("Scene/environment/SunRenderer CPU view", function () {
  it("uses physical solar radius and observer distance", function () {
    const renderer = new SolarViewState();
    const au = 149597870700;
    const result = renderer.capture(
      _view(),
      { sunPositionWC: new Cartesian3(0, 0, -au) },
      Ellipsoid.WGS84,
      1,
    );
    expect(result.angularRadius).toBeCloseTo(
      Math.asin(CesiumMath.SOLAR_RADIUS / au),
      14,
    );
    expect(result.values.directionCosRadius.slice(0, 3)).toEqual([0, 0, -1]);
    expect(Object.isFrozen(result.values)).toBe(true);
    renderer.destroy();
  });

  it("keeps off-centre projection in the view ray instead of shifting the sun", function () {
    const renderer = new SolarViewState();
    const celestial = { sunPositionWC: new Cartesian3(0, 0, -149597870700) };
    const center = renderer.capture(_view(), celestial, Ellipsoid.WGS84, 1);
    const shifted = renderer.capture(_view(0.5), celestial, Ellipsoid.WGS84, 1);
    expect(center.values.rayForward).toEqual([0, 0, -1, 0]);
    expect(shifted.values.rayForward).toEqual([0.5, 0, -1, 0]);
    expect(shifted.values.directionCosRadius).toEqual(
      center.values.directionCosRadius,
    );
    renderer.destroy();
  });

  it("captures camera parallax without changing material identity or revision", function () {
    const renderer = new SolarViewState();
    const material = renderer.parameters;
    const celestial = { sunPositionWC: new Cartesian3(0, 0, -149597870700) };
    const first = renderer.capture(_view(), celestial, Ellipsoid.WGS84, 1);
    const moved = renderer.capture(
      _view(0, Matrix4.fromTranslation(new Cartesian3(-1e7, 0, 0))),
      celestial,
      Ellipsoid.WGS84,
      1,
    );
    expect(moved.values.directionCosRadius[0]).toBeLessThan(0);
    expect(first.values.directionCosRadius[0]).toBe(0);
    expect(renderer.parameters).toBe(material);
    renderer.destroy();
  });

  it("rejects unsafe solar storage rather than clipping radiance", function () {
    const renderer = new SolarViewState();
    const celestial = { sunPositionWC: new Cartesian3(0, 0, -149597870700) };
    for (const scale of [0, -1, NaN, Infinity, 100]) {
      expect(() =>
        renderer.capture(_view(), celestial, Ellipsoid.WGS84, scale),
      ).toThrowError(RangeError);
    }
    expect(() =>
      renderer.capture(
        { ..._view(), convention: "reverse-z-finite-orthographic" },
        celestial,
        Ellipsoid.WGS84,
        1,
      ),
    ).toThrowError(Error);
    renderer.destroy();
    renderer.destroy();
    expect(() =>
      renderer.capture(_view(), celestial, Ellipsoid.WGS84, 1),
    ).toThrowError(Error);
  });
});
