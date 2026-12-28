// GPU compute shader that bakes one multi-scale ROI TerrainModificationMap page
// into `modOperatorTex` (rgba32float closed-form affine+cut operator) and
// `modControlTex` (rgba16float smooth weight, narrow-band clip SDF in texels, fill weight).
// Strictly 4 read-only storage buffers + 2 storage textures (well within WebGPU 1.0 Core limits).

const TM_BAKE_TWO_PI: f32 = 6.283185307179586;
const TM_BAKE_INV_TWO_PI: f32 = 0.15915494309189535;
const TM_BAKE_KIND_CLIP: u32 = 0u;
const TM_BAKE_KIND_FLATTEN: u32 = 1u;
const TM_BAKE_KIND_EXCAVATE_ABS: u32 = 2u;
const TM_BAKE_KIND_EXCAVATE_REL: u32 = 3u;
const TM_BAKE_STAMP_REPLACE: u32 = 0u;
const TM_BAKE_STAMP_ADD: u32 = 1u;
const TM_BAKE_STAMP_MIN: u32 = 2u;

struct BakePageUniforms {
  // (westHigh, westLow, southHigh, southLow) in radians.
  originHL: vec4<f32>,
  // (spanLon, spanLat, metersPerTexelX, metersPerTexelY).
  spanMetric: vec4<f32>,
  // (regionStart, regionCount, stampStart, stampCount).
  spans: vec4<u32>,
  // (resolution, boundsResolution, pad0, pad1).
  dims: vec4<u32>,
}

struct BakeRegionDesc {
  // (centerLonHigh, centerLonLow, centerLatHigh, centerLatLow) in radians.
  originHL: vec4<f32>,
  // (halfSpanLon, halfSpanLat, metersPerRadLon, metersPerRadLat).
  scaleBounds: vec4<f32>,
  // (targetHeight, depth, blendDistance, fillAlpha).
  heightParams: vec4<f32>,
  // (vertStart, vertCount, kindCode, orderIdx).
  info: vec4<u32>,
}

struct BakeStampDesc {
  // (westHigh, westLow, southHigh, southLow) in radians.
  originHL: vec4<f32>,
  // (spanLon, spanLat, invSpanLon, invSpanLat).
  spanInfo: vec4<f32>,
  // (dataOffset, width, height, modeCode).
  info: vec4<u32>,
  // (orderIdx, pad0, pad1, pad2).
  orderInfo: vec4<u32>,
}

@group(0) @binding(0) var<uniform> bakePage: BakePageUniforms;
@group(0) @binding(1) var<storage, read> bakeRegions: array<BakeRegionDesc>;
@group(0) @binding(2) var<storage, read> bakeVerts: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read> bakeStamps: array<BakeStampDesc>;
@group(0) @binding(4) var<storage, read> bakeStampData: array<vec2<f32>>;
@group(0) @binding(5) var outOperatorTex: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var outControlTex: texture_storage_2d<rgba16float, write>;

fn tbWrapDeltaLon(dLon: f32) -> f32 {
  return dLon - round(dLon * TM_BAKE_INV_TWO_PI) * TM_BAKE_TWO_PI;
}

fn tbRegionSdfMeters(reg: BakeRegionDesc, u: f32, v: f32) -> vec2<f32> {
  let dLon = tbWrapDeltaLon(
    (bakePage.originHL.x - reg.originHL.x) +
    (bakePage.originHL.y - reg.originHL.y) +
    u * bakePage.spanMetric.x
  );
  let dLat =
    (bakePage.originHL.z - reg.originHL.z) +
    (bakePage.originHL.w - reg.originHL.w) +
    v * bakePage.spanMetric.y;

  let padLon = reg.scaleBounds.x + 1.0e-7;
  let padLat = reg.scaleBounds.y + 1.0e-7;
  if (abs(dLon) > padLon || abs(dLat) > padLat) {
    let ox = max(0.0, abs(dLon) - reg.scaleBounds.x) * reg.scaleBounds.z;
    let oy = max(0.0, abs(dLat) - reg.scaleBounds.y) * reg.scaleBounds.w;
    return vec2<f32>(max(length(vec2<f32>(ox, oy)), 1.0e5), 0.0);
  }

  let px = dLon * reg.scaleBounds.z;
  let py = dLat * reg.scaleBounds.w;
  let vStart = reg.info.x;
  let vCount = reg.info.y;
  var inside = false;
  var minDistSq = 1.0e30;
  var prev = bakeVerts[vStart + vCount - 1u];
  for (var i: u32 = 0u; i < vCount; i = i + 1u) {
    let curr = bakeVerts[vStart + i];
    if ((curr.y > py) != (prev.y > py)) {
      let xHit = curr.x + ((py - curr.y) * (prev.x - curr.x)) / (prev.y - curr.y);
      if (px < xHit) {
        inside = !inside;
      }
    }
    let e = curr - prev;
    let w = vec2<f32>(px, py) - prev;
    let lenSq = dot(e, e);
    let t = select(0.0, clamp(dot(w, e) / lenSq, 0.0, 1.0), lenSq > 1.0e-12);
    let d = w - e * t;
    minDistSq = min(minDistSq, dot(d, d));
    prev = curr;
  }
  let dist = sqrt(minDistSq);
  return vec2<f32>(select(dist, -dist, inside), select(0.0, 1.0, inside));
}

fn tbSampleStamp(stamp: BakeStampDesc, u: f32, v: f32) -> vec2<f32> {
  let dLon = tbWrapDeltaLon(
    (bakePage.originHL.x - stamp.originHL.x) +
    (bakePage.originHL.y - stamp.originHL.y) +
    u * bakePage.spanMetric.x
  );
  let dLat =
    (bakePage.originHL.z - stamp.originHL.z) +
    (bakePage.originHL.w - stamp.originHL.w) +
    v * bakePage.spanMetric.y;
  if (dLon < 0.0 || dLon > stamp.spanInfo.x || dLat < 0.0 || dLat > stamp.spanInfo.y) {
    return vec2<f32>(0.0, 0.0);
  }
  let su = clamp(dLon * stamp.spanInfo.z, 0.0, 1.0);
  let sv = clamp(dLat * stamp.spanInfo.w, 0.0, 1.0);
  let wU = stamp.info.y;
  let hU = stamp.info.z;
  let fx = su * f32(wU - 1u);
  let fy = (1.0 - sv) * f32(hU - 1u);
  let x0 = u32(floor(fx));
  let y0 = u32(floor(fy));
  let x1 = min(wU - 1u, x0 + 1u);
  let y1 = min(hU - 1u, y0 + 1u);
  let tx = fx - f32(x0);
  let ty = fy - f32(y0);

  let baseOff = stamp.info.x;
  let d00 = bakeStampData[baseOff + y0 * wU + x0];
  let d10 = bakeStampData[baseOff + y0 * wU + x1];
  let d01 = bakeStampData[baseOff + y1 * wU + x0];
  let d11 = bakeStampData[baseOff + y1 * wU + x1];

  let w00 = d00.y * (1.0 - tx) * (1.0 - ty);
  let w10 = d10.y * tx * (1.0 - ty);
  let w01 = d01.y * (1.0 - tx) * ty;
  let w11 = d11.y * tx * ty;
  let wSum = w00 + w10 + w01 + w11;
  if (wSum <= 1.0e-5) {
    return vec2<f32>(0.0, 0.0);
  }
  let val = (d00.x * w00 + d10.x * w10 + d01.x * w01 + d11.x * w11) / wSum;
  return vec2<f32>(val, clamp(wSum, 0.0, 1.0));
}

@compute @workgroup_size(8, 8)
fn bakeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let res = bakePage.dims.x;
  if (gid.x >= res || gid.y >= res) {
    return;
  }
  let invLast = 1.0 / f32(max(1u, res - 1u));
  let u = f32(gid.x) * invLast;
  let v = 1.0 - f32(gid.y) * invLast;
  let texelMeters = max(0.01, max(bakePage.spanMetric.z, bakePage.spanMetric.w));

  var scaleA = 1.0;
  var biasB = 0.0;
  var cutMaxH = 1.0e9;
  var cutWeight = 0.0;
  var maxHeightWeight = 0.0;
  var fillWeight = 0.0;
  var clipSdfTexels = 4.0;

  let regStart = bakePage.spans.x;
  let regEnd = regStart + bakePage.spans.y;
  let stampStart = bakePage.spans.z;
  let stampEnd = stampStart + bakePage.spans.w;
  var ri: u32 = regStart;
  var si: u32 = stampStart;
  let totalItems = bakePage.spans.y + bakePage.spans.w;

  for (var stepIdx: u32 = 0u; stepIdx < totalItems; stepIdx = stepIdx + 1u) {
    var pickRegion = false;
    if (ri < regEnd && si < stampEnd) {
      pickRegion = bakeRegions[ri].info.w <= bakeStamps[si].orderInfo.x;
    } else if (ri < regEnd) {
      pickRegion = true;
    }

    if (pickRegion) {
      let reg = bakeRegions[ri];
      ri = ri + 1u;
      let sdfRes = tbRegionSdfMeters(reg, u, v);
      let sdfM = sdfRes.x;
      let inside = sdfRes.y > 0.5;
      let kindCode = reg.info.z;

      if (kindCode == TM_BAKE_KIND_CLIP) {
        let sdfTex = clamp(sdfM / texelMeters, -4.0, 4.0);
        clipSdfTexels = min(clipSdfTexels, sdfTex);
      } else {
        let blendM = reg.heightParams.z;
        var w = 0.0;
        if (blendM <= 0.0) {
          w = select(0.0, 1.0, inside);
        } else if (inside) {
          w = 1.0;
        } else if (sdfM < blendM) {
          let t = 1.0 - sdfM / blendM;
          w = t * t * (3.0 - 2.0 * t);
        }
        if (w > 0.0) {
          maxHeightWeight = max(maxHeightWeight, w);
          if (reg.heightParams.w > 0.0) {
            fillWeight = max(fillWeight, w);
          }
          if (kindCode == TM_BAKE_KIND_FLATTEN) {
            let tmTargetH = reg.heightParams.x;
            scaleA = scaleA * (1.0 - w);
            biasB = biasB * (1.0 - w) + tmTargetH * w;
            cutWeight = cutWeight * (1.0 - w);
          } else if (kindCode == TM_BAKE_KIND_EXCAVATE_REL) {
            let delta = -reg.heightParams.y * w;
            biasB = biasB + delta;
            if (cutWeight > 0.0) {
              cutMaxH = cutMaxH + delta;
            }
          } else if (kindCode == TM_BAKE_KIND_EXCAVATE_ABS) {
            let cutH = reg.heightParams.x;
            cutMaxH = select(cutH, min(cutMaxH, cutH), cutWeight > 0.0);
            cutWeight = max(cutWeight, w);
          }
        }
      }
    } else if (si < stampEnd) {
      let st = bakeStamps[si];
      si = si + 1u;
      let smp = tbSampleStamp(st, u, v);
      let w = smp.y;
      if (w > 0.0) {
        maxHeightWeight = max(maxHeightWeight, w);
        let modeCode = st.info.w;
        if (modeCode == TM_BAKE_STAMP_REPLACE) {
          scaleA = scaleA * (1.0 - w);
          biasB = biasB * (1.0 - w) + smp.x * w;
          cutWeight = cutWeight * (1.0 - w);
        } else if (modeCode == TM_BAKE_STAMP_ADD) {
          let delta = smp.x * w;
          biasB = biasB + delta;
          if (cutWeight > 0.0) {
            cutMaxH = cutMaxH + delta;
          }
        } else {
          cutMaxH = select(smp.x, min(cutMaxH, smp.x), cutWeight > 0.0);
          cutWeight = max(cutWeight, w);
        }
      }
    }
  }

  textureStore(outOperatorTex, vec2<i32>(gid.xy), vec4<f32>(scaleA, biasB, cutMaxH, cutWeight));
  textureStore(outControlTex, vec2<i32>(gid.xy), vec4<f32>(maxHeightWeight, clipSdfTexels, fillWeight, 0.0));
}
