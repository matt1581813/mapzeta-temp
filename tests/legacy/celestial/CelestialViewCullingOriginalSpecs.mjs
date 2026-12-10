// Original CPU numeric/culling assertions; real MapZeta owners, Apache-2.0.
import {Cartesian3,Matrix3,Matrix4,Ellipsoid,PerspectiveFrustum,PerspectiveOffCenterFrustum,Math as CesiumMath} from "@cesium/core";
import {ViewDepthState} from "../../../src/render/scene/ViewDepthState.js";
import {SolarViewState} from "../../../src/render/features/environment/celestial/SolarViewState.js";
import {LunarViewState} from "../../../src/render/features/environment/celestial/LunarViewState.js";
import {isSolarDiskOutsideView,isLunarDiskOutsideView} from "../../../src/render/features/environment/celestial/isCelestialBodyOutsideView.js";
/** Captures a real solar view with no GPU stand-in or copied culling algorithm. */
function _sun(x, y, z, offset = 0) {
  const renderer = new SolarViewState();
  try {
    const depth = new ViewDepthState().prepare({
      frustum: new PerspectiveOffCenterFrustum({
        left: -1 + offset,
        right: 1 + offset,
        top: 1,
        bottom: -1,
        near: 1,
        far: 1e12,
      }),
      viewMatrix: Matrix4.IDENTITY,
      viewport: { x: 0, y: 0, width: 64, height: 64 },
    });
    return renderer.capture(
      depth,
      {
        sunPositionWC: new Cartesian3(
          x * 149597870700,
          y * 149597870700,
          z * 149597870700,
        ),
      },
      undefined,
      1,
    );
  } finally {
    renderer.destroy();
  }
}

/** Supplies the shader's unit-sphere coordinates; physical ellipsoid scaling is an affine basis change. */
function _moon(x, y, z, sx = 1, sy = 1, sz = 1) {
  return {
    moonOrigin: [-x, -y, -z, 0],
    moonRight: [sx, 0, 0, 0],
    moonUp: [0, sy, 0, 0],
    moonForward: [0, 0, -sz, 0],
  };
}

describe("Scene/environment celestial view culling", () => {
  it("rejects complete solar disks beyond each side and behind the camera", () => {
    for (const xyz of [
      [4, 0, -1],
      [-4, 0, -1],
      [0, 4, -1],
      [0, -4, -1],
      [0, 0, 1],
    ]) {
      expect(isSolarDiskOutsideView(_sun(...xyz)))
        .withContext(String(xyz))
        .toBe(true);
    }
    expect(isSolarDiskOutsideView(_sun(0, 0, -1))).toBe(false);
  });
  it("keeps a solar rim inside the image even when its center is outside", () => {
    for (const xyz of [
      [1.002, 0, -1],
      [-1.002, 0, -1],
      [0, 1.002, -1],
      [0, -1.002, -1],
    ]) {
      expect(isSolarDiskOutsideView(_sun(...xyz)))
        .withContext(String(xyz))
        .toBe(false);
    }
  });
  it("uses the off-center ray cone rather than the centered-camera approximation", () => {
    expect(isSolarDiskOutsideView(_sun(0, 0, -1, 2))).toBe(true);
    expect(isSolarDiskOutsideView(_sun(2, 0, -1, 2))).toBe(false);
    expect(isSolarDiskOutsideView(_sun(1, 0, -1, 2))).toBe(false);
  });
  it("keeps a subpixel solar disk whose f32 cosine rounds to one", () => {
    expect(isSolarDiskOutsideView(_sun(0, 0, -100000))).toBe(false);
  });
  it("preserves lunar contact, opaque dark-side geometry and unequal axis scales", () => {
    expect(isLunarDiskOutsideView(_moon(0, 0, -20))).toBe(false);
    expect(isLunarDiskOutsideView(_moon(0, 0, 20))).toBe(true);
    expect(isLunarDiskOutsideView(_moon(20 + Math.SQRT2, 0, -20))).toBe(false);
    expect(isLunarDiskOutsideView(_moon(23, 0, -20))).toBe(true);
    expect(isLunarDiskOutsideView(_moon(35, 0, -20, 2, 1, 1))).toBe(false);
    expect(isLunarDiskOutsideView(_moon(45, 0, -20, 2, 1, 1))).toBe(true);
    expect(isLunarDiskOutsideView(_moon(0, 0, 0))).toBe(false);
  });
  it("never rejects sampled shader sphere intersections across a grid of centers and anisotropic bases", () => {
    for (const sx of [0.1, 1, 10]) {
      for (let x = -30; x <= 30; x += 3) {
        for (let y = -30; y <= 30; y += 5) {
          const v = _moon(x, y, -20, sx, 0.6, 1.4);
          if (!isLunarDiskOutsideView(v)) {
            continue;
          }
          // Independent reference: the shader's ray/unit-sphere intersection,
          // not the production side-plane exclusion calculation.
          for (let u = -1; u <= 1; u += 0.25) {
            for (let w = -1; w <= 1; w += 0.25) {
              const rx = Math.fround(v.moonRight[0]) * u;
              const ry = Math.fround(v.moonUp[1]) * w;
              const rz = Math.fround(v.moonForward[2]);
              const length = Math.hypot(rx, ry, rz);
              const dx = rx / length,
                dy = ry / length,
                dz = rz / length;
              const ox = v.moonOrigin[0],
                oy = v.moonOrigin[1],
                oz = v.moonOrigin[2];
              const cross2 =
                (oy * dz - oz * dy) ** 2 +
                (oz * dx - ox * dz) ** 2 +
                (ox * dy - oy * dx) ** 2;
              expect(cross2 <= 1 && ox * dx + oy * dy + oz * dz < 0)
                .withContext(`${sx},${x},${y},${u},${w}`)
                .toBe(false);
            }
          }
        }
      }
    }
  });
});
