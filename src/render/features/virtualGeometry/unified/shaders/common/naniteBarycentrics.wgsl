// Analytic perspective-correct barycentric derivatives and cotangent-frame implicit TBN for deferred VisBuffer shading.
// Eliminates hardware 2x2 quad dpdx/dpdy seams across sub-pixel Nanite triangle and cluster boundaries.
struct NaniteBarycentrics {
  value: vec3f,
  ddx: vec3f,
  ddy: vec3f,
  det: f32,
}

struct NaniteDualVec2 {
  value: vec2f,
  ddx: vec2f,
  ddy: vec2f,
}

struct NaniteDualVec3 {
  value: vec3f,
  ddx: vec3f,
  ddy: vec3f,
}

// Compute exact perspective-correct barycentrics and their pixel-space partial derivatives (d/dx_px, d/dy_px)
// directly from clip-space triangle vertices (c0, c1, c2), pixel NDC, and (1/viewportW, 1/viewportH).
fn computeNaniteBarycentrics(
  c0: vec4f,
  c1: vec4f,
  c2: vec4f,
  ndc: vec2f,
  invViewport: vec2f
) -> NaniteBarycentrics {
  let e0 = c0.xy - ndc * c0.w;
  let e1 = c1.xy - ndc * c1.w;
  let e2 = c2.xy - ndc * c2.w;
  let ex = vec3f(e0.x, e1.x, e2.x);
  let ey = vec3f(e0.y, e1.y, e2.y);
  let cw = vec3f(c0.w, c1.w, c2.w);
  let wb = cross(ex, ey);
  let sumB = wb.x + wb.y + wb.z;
  if (abs(sumB) <= 1e-12) {
    return NaniteBarycentrics(vec3f(1.0, 0.0, 0.0), vec3f(0.0), vec3f(0.0), 0.0);
  }
  let invSum = 1.0 / sumB;
  let b = wb * invSum;

  // ndc.x = px * 2 * invViewport.x - 1 => d(e_i.x)/dpx = -c_i.w * 2 * invViewport.x
  // ndc.y = 1 - py * 2 * invViewport.y => d(e_i.y)/dpy = +c_i.w * 2 * invViewport.y
  let dWbDx = cross(cw * (-2.0 * invViewport.x), ey);
  let dWbDy = cross(ex, cw * (2.0 * invViewport.y));
  let dSumDx = dWbDx.x + dWbDx.y + dWbDx.z;
  let dSumDy = dWbDy.x + dWbDy.y + dWbDy.z;
  let dBdx = clamp((dWbDx - b * dSumDx) * invSum, vec3f(-16.0), vec3f(16.0));
  let dBdy = clamp((dWbDy - b * dSumDy) * invSum, vec3f(-16.0), vec3f(16.0));
  return NaniteBarycentrics(b, dBdx, dBdy, sumB);
}

fn interpolateNaniteVec2(v0: vec2f, v1: vec2f, v2: vec2f, bary: NaniteBarycentrics) -> NaniteDualVec2 {
  let val = v0 * bary.value.x + v1 * bary.value.y + v2 * bary.value.z;
  let ddx = v0 * bary.ddx.x + v1 * bary.ddx.y + v2 * bary.ddx.z;
  let ddy = v0 * bary.ddy.x + v1 * bary.ddy.y + v2 * bary.ddy.z;
  return NaniteDualVec2(val, ddx, ddy);
}

fn interpolateNaniteVec3(v0: vec3f, v1: vec3f, v2: vec3f, bary: NaniteBarycentrics) -> NaniteDualVec3 {
  let val = v0 * bary.value.x + v1 * bary.value.y + v2 * bary.value.z;
  let ddx = v0 * bary.ddx.x + v1 * bary.ddx.y + v2 * bary.ddx.z;
  let ddy = v0 * bary.ddy.x + v1 * bary.ddy.y + v2 * bary.ddy.z;
  return NaniteDualVec3(val, ddx, ddy);
}

// Perturb world-space shading normal with an OpenGL (+Y up / -V) tangent-space normal map using
// analytic screen-space derivatives (WebGPU screen-down +y convention) without explicit vertex tangents.
fn perturbNormalImplicitTangent(
  worldNormal: vec3f,
  dPosDx: vec3f,
  dPosDy: vec3f,
  dUvDx: vec2f,
  dUvDy: vec2f,
  mapNormalGl: vec3f
) -> vec3f {
  let n = normalize(worldNormal);
  let dp2perp = cross(n, dPosDy);
  let dp1perp = cross(dPosDx, n);
  let t = dp2perp * dUvDx.x + dp1perp * dUvDy.x;
  let bUv = dp2perp * dUvDx.y + dp1perp * dUvDy.y;
  let invMaxSq = max(dot(t, t), dot(bUv, bUv));
  if (invMaxSq <= 1e-16) {
    return n;
  }
  let invMax = inverseSqrt(invMaxSq);
  // glTF image V increases downward, while OpenGL normal maps (+Y) point upward (-V).
  let tangent = t * invMax;
  let bitangentUp = -bUv * invMax;
  return normalize(tangent * mapNormalGl.x + bitangentUp * mapNormalGl.y + n * mapNormalGl.z);
}
