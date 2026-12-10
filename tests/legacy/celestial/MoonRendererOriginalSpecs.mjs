// Original CPU numeric/culling assertions; real MapZeta owners, Apache-2.0.
import {Cartesian3,Matrix3,Matrix4,Ellipsoid,PerspectiveFrustum,PerspectiveOffCenterFrustum,Math as CesiumMath} from "@cesium/core";
import {ViewDepthState} from "../../../src/render/scene/ViewDepthState.js";
import {SolarViewState} from "../../../src/render/features/environment/celestial/SolarViewState.js";
import {LunarViewState} from "../../../src/render/features/environment/celestial/LunarViewState.js";
import {isSolarDiskOutsideView,isLunarDiskOutsideView} from "../../../src/render/features/environment/celestial/isCelestialBodyOutsideView.js";
/** Creates CPU view inputs with no GPU resource stand-ins.
 * @returns {object} Body, renderer and authoritative depth snapshot.
 * @private
 */
function _fixture(ellipsoid = Ellipsoid.MOON) {
  const renderer = new LunarViewState(ellipsoid);
  const depth = new ViewDepthState().prepare({
    frustum: new PerspectiveFrustum({
      fov: 1,
      aspectRatio: 1,
      near: 1,
      far: 1e12,
    }),
    viewMatrix: Matrix4.IDENTITY,
    viewport: { x: 0, y: 0, width: 64, height: 64 },
  });
  const celestial = {
    moonPositionWC: new Cartesian3(0, 0, -384400000),
    sunPositionWC: new Cartesian3(0, 0, 149597870700),
    moonFixedToWorld: Matrix3.IDENTITY,
  };
  return { renderer, depth, celestial };
}

describe("Scene/environment/MoonRenderer", function () {
  it("captures full and new Moon directions without changing material identity", function () {
    const f = _fixture();
    const material = f.renderer.parameters;
    const a = f.renderer.capture(f.depth, f.celestial, undefined, 1);
    f.celestial.sunPositionWC.z = -149597870700;
    const b = f.renderer.capture(f.depth, f.celestial, undefined, 1);
    expect(a.lightDirection[2]).toBe(1);
    expect(b.lightDirection[2]).toBe(-1);
    expect(a.moonOrigin).toEqual(b.moonOrigin);
    expect(f.renderer.parameters).toBe(material);
    expect(a.inverseRadii).toEqual([0, 0, 0, 0]);
    f.renderer.destroy();
  });
  it("transforms lunar orientation instead of rotating the phase with the texture", function () {
    const f = _fixture();
    const a = f.renderer.capture(f.depth, f.celestial, undefined, 1);
    f.celestial.moonFixedToWorld = Matrix3.fromRotationY(Math.PI / 2);
    const b = f.renderer.capture(f.depth, f.celestial, undefined, 1);
    expect(Math.abs(b.lightDirection[0])).toBeCloseTo(1, 12);
    expect(b.rayForward).toEqual(a.rayForward);
    f.renderer.destroy();
  });
  it("supports original non-spherical ellipsoids and explicit zero Scene light", function () {
    const f = _fixture(new Ellipsoid(2, 3, 4));
    const light = {direction:Cartesian3.UNIT_X,illuminanceLux:0,intensity:1,color:{red:1,green:1,blue:1,alpha:1}};
    const view = f.renderer.capture(f.depth, f.celestial, undefined, 1, light);
    expect(view.geodeticScale.slice(0, 3)).toEqual([1, 2 / 3, 0.5]);
    expect(view.lightDirection[3]).toBe(0);
    expect(f.renderer.getMaximumLuminance(light)).toBe(0);
    f.renderer.destroy();
  });
  it("rejects stale views and unrepresentable storage", function () {
    const f = _fixture();
    expect(() =>
      f.renderer.capture(
        { ...f.depth, convention: "normal" },
        f.celestial,
        undefined,
        1,
      ),
    ).toThrowError();
    expect(() =>
      f.renderer.capture(f.depth, f.celestial, undefined, 1e20),
    ).toThrowError(RangeError);
    f.renderer.destroy();
    expect(() =>
      f.renderer.capture(f.depth, f.celestial, undefined, 1),
    ).toThrowError();
  });
});
