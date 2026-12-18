// MapZeta WindSlice2DPass shader body (appended after frozen `sceneWindSample.wgsl`).
// Independent @group(1) consumer: 0 storage buffers, Reverse-Z depth-tested translucent diagnostic slice.
// Displays green->yellow->red speed heatmap (configurable minSpeed/maxSpeed), solid building cutout, and flow arrows.

struct WindSliceParams {
  // 0x00: Combined view-projection relative to Hub anchor ENU (computed in CPU Float64 -> Float32)
  viewProjEnu: mat4x4f,
  // 0x40: xyz = slice center in Hub ENU (m), w = slice opacity [0..1]
  originOpacity: vec4f,
  // 0x50: xyz = slice U half-vector in Hub ENU (m), w = minSpeedMps (green floor)
  axisUMinSpd: vec4f,
  // 0x60: xyz = slice V half-vector in Hub ENU (m), w = maxSpeedMps (red ceiling)
  axisVMaxSpd: vec4f,
  // 0x70: x = arrowCellSizeM, y = showArrows (0 or 1), z = sliceHalfSpanU, w = sliceHalfSpanV
  visualCfg: vec4f,
}

@group(0) @binding(0) var<uniform> sliceParams: WindSliceParams;

struct SliceVsOut {
  @builtin(position) clipPos: vec4f,
  @location(0) localEnu: vec3f,
  @location(1) sliceUv: vec2f,
}

@vertex
fn vsWindSlice(@builtin(vertex_index) vid: u32) -> SliceVsOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0),
    vec2f( 1.0, -1.0),
    vec2f(-1.0,  1.0),
    vec2f(-1.0,  1.0),
    vec2f( 1.0, -1.0),
    vec2f( 1.0,  1.0)
  );
  let c = corners[vid];
  let posEnu =
    sliceParams.originOpacity.xyz +
    sliceParams.axisUMinSpd.xyz * c.x +
    sliceParams.axisVMaxSpd.xyz * c.y;
  var out: SliceVsOut;
  out.clipPos = sliceParams.viewProjEnu * vec4f(posEnu, 1.0);
  out.localEnu = posEnu;
  out.sliceUv = c * 0.5 + vec2f(0.5);
  return out;
}

fn mzWindSpeedColor(tRaw: f32) -> vec3f {
  let t = clamp(tRaw, 0.0, 1.0);
  // Deep teal-green (low) -> vivid emerald -> warm gold -> fiery orange-red (high)
  let c0 = vec3f(0.06, 0.56, 0.44);
  let c1 = vec3f(0.18, 0.84, 0.36);
  let c2 = vec3f(0.96, 0.82, 0.16);
  let c3 = vec3f(0.96, 0.20, 0.12);
  if (t < 0.33) {
    return mix(c0, c1, t / 0.33);
  }
  if (t < 0.68) {
    return mix(c1, c2, (t - 0.33) / 0.35);
  }
  return mix(c2, c3, (t - 0.68) / 0.32);
}

fn evalArrowMask(planeCoordM: vec2f, dir2D: vec2f, cellM: f32) -> f32 {
  if (cellM <= 0.5) {
    return 0.0;
  }
  let p = (fract(planeCoordM / cellM) - vec2f(0.5)) * 2.0; // [-1, 1]
  // Rotate cell coords into arrow frame (x along flow direction, y perpendicular)
  let rx = dot(p, dir2D);
  let ry = abs(-p.x * dir2D.y + p.y * dir2D.x);
  // Shaft: x in [-0.55, 0.32], |y| < 0.11
  let shaft = step(-0.55, rx) * step(rx, 0.32) * (1.0 - smoothstep(0.08, 0.14, ry));
  // Head: x in [0.22, 0.68], |y| < (0.68 - x) * 0.65
  let headHalf = max(0.0, (0.68 - rx) * 0.68);
  let head = step(0.22, rx) * step(rx, 0.68) * (1.0 - smoothstep(headHalf - 0.05, headHalf + 0.04, ry));
  return clamp(max(shaft, head), 0.0, 1.0);
}

@fragment
fn fsWindSlice(in: SliceVsOut) -> @location(0) vec4f {
  // Convert Hub ENU position to relative ECEF for mzSampleSceneWind
  let relEcef =
    mzWind.east.xyz * in.localEnu.x +
    mzWind.north.xyz * in.localEnu.y +
    mzWind.up.xyz * in.localEnu.z;
  let wSample = mzSampleSceneWind(WindPosition(relEcef));

  let opacity = clamp(sliceParams.originOpacity.w, 0.0, 1.0);
  if (wSample.fluidWeight < 0.5) {
    // Solid building cross-section with crisp diagonal hatch
    let hatch = step(0.5, fract((in.localEnu.x + in.localEnu.y + in.localEnu.z) * 0.12));
    let solidCol = mix(vec3f(0.14, 0.17, 0.24), vec3f(0.28, 0.32, 0.42), hatch * 0.45);
    return vec4f(solidCol, opacity * 0.85);
  }

  let speed = length(wSample.velocityEcefMps);
  let minSpd = sliceParams.axisUMinSpd.w;
  let maxSpd = max(minSpd + 0.5, sliceParams.axisVMaxSpd.w);
  let t = (speed - minSpd) / (maxSpd - minSpd);
  var col = mzWindSpeedColor(t);

  // Project 3D ECEF velocity onto slice plane axes for diagnostic vector arrows
  if (sliceParams.visualCfg.y > 0.5 && speed > 0.2) {
    let uAxisEnu = normalize(sliceParams.axisUMinSpd.xyz);
    let vAxisEnu = normalize(sliceParams.axisVMaxSpd.xyz);
    let velEnu = vec3f(
      dot(wSample.velocityEcefMps, mzWind.east.xyz),
      dot(wSample.velocityEcefMps, mzWind.north.xyz),
      dot(wSample.velocityEcefMps, mzWind.up.xyz)
    );
    let flow2D = vec2f(dot(velEnu, uAxisEnu), dot(velEnu, vAxisEnu));
    let flowLen = length(flow2D);
    if (flowLen > 0.15) {
      let planeCoord = vec2f(
        (in.sliceUv.x - 0.5) * 2.0 * sliceParams.visualCfg.z,
        (in.sliceUv.y - 0.5) * 2.0 * sliceParams.visualCfg.w
      );
      let arrow = evalArrowMask(planeCoord, flow2D / flowLen, sliceParams.visualCfg.x);
      col = mix(col, vec3f(0.98, 0.99, 1.0), arrow * 0.72);
    }
  }

  // Subtle edge vignette fade at slice border
  let edgeDist = min(min(in.sliceUv.x, 1.0 - in.sliceUv.x), min(in.sliceUv.y, 1.0 - in.sliceUv.y));
  let borderFade = smoothstep(0.0, 0.03, edgeDist);
  return vec4f(col, opacity * borderFade);
}
