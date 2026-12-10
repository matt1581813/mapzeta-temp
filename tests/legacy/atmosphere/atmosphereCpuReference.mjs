// Independent Float64 numerical oracle. This module imports no production
// shader/coordinate/scheduler implementation and never reads generated WGSL.
const PI = Math.PI;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a) => Math.hypot(...a);
const point = (o, d, t) => o.map((v, i) => v + d[i] * t);

/** Independent positive shell intersection, including immediate ground rays.
 * @param {object} p SI-to-km medium values supplied as test data.
 * @param {number[]} origin Float64 km position.
 * @param {number[]} direction Unit mapped direction.
 * @returns {object} Physical entry/end and ground provenance.
 */
function shell(p, origin, direction) {
  const radius = length(origin);
  const b = dot(origin, direction);
  const roots = (sphere) => {
    const c = (radius - sphere) * (radius + sphere);
    const disc = b * b - c;
    return disc < 0 ? undefined : [-b - Math.sqrt(disc), -b + Math.sqrt(disc)];
  };
  const top = roots(p.bottomRadius + p.atmosphereHeight);
  if (!top || top[1] <= 0 || radius < p.bottomRadius - 1e-7) {
    return { entry: 0, end: 0, ground: false };
  }
  const entry = Math.max(0, top[0]);
  let end = top[1];
  let ground = false;
  const bottom = roots(p.bottomRadius);
  if (bottom && b < 0 && bottom[0] >= entry - 1e-7) {
    end = Math.max(entry, bottom[0]);
    ground = true;
  }
  return { entry, end, ground };
}

/** @param {object} p Medium data. @param {number} height Shell km height.
 * @returns {number[]} Independently evaluated Rayleigh/Mie/ozone number densities.
 */
function density(p, height) {
  if (height < -0.00001 || height > p.atmosphereHeight + 0.00001) {
    return [0, 0, 0];
  }
  const h = Math.max(0, height);
  const ozone = Math.max(
    0,
    Math.min(
      (h - p.ozoneLowerHeight) / (p.ozonePeakHeight - p.ozoneLowerHeight),
      (p.ozoneUpperHeight - h) / (p.ozoneUpperHeight - p.ozonePeakHeight),
    ),
  );
  return [
    Math.exp(-h / p.rayleighScaleHeight),
    Math.exp(-h / p.mieScaleHeight),
    ozone,
  ];
}

/** @param {object} p Medium data. @param {number[]} d Number densities.
 * @returns {number[]} RGB extinction / km.
 */
function extinction(p, d) {
  return p.rayleighScattering.map(
    (r, i) =>
      r * d[0] + p.mieExtinction[i] * d[1] + p.absorptionExtinction[i] * d[2],
  );
}

/** Composite Simpson rule, independent of WGSL's quadratic midpoint sampling.
 * @param {object} p Medium data.
 * @param {number[]} origin Float64 km origin.
 * @param {number[]} direction Unit ray.
 * @param {number} distance Km optical segment length.
 * @param {number} [steps=2048] Even high-precision oracle resolution.
 * @returns {number[]} RGB transmission.
 */
function transmission(p, origin, direction, distance, steps = 2048) {
  if (distance <= 0) {
    return [1, 1, 1];
  }
  const n = steps + (steps % 2);
  const dt = distance / n;
  const tau = [0, 0, 0];
  for (let i = 0; i <= n; i++) {
    const e = extinction(
      p,
      density(p, length(point(origin, direction, i * dt)) - p.bottomRadius),
    );
    const weight = i === 0 || i === n ? 1 : i % 2 ? 4 : 2;
    for (let c = 0; c < 3; c++) {
      tau[c] += (e[c] * weight * dt) / 3;
    }
  }
  return tau.map((value) => Math.exp(-value));
}

/** @param {object} p Medium data. @param {number[]} position Float64 source position.
 * @param {number[]} light Unit light direction. @param {number} [steps=128] Simpson steps.
 * @returns {number[]} Source-to-sample transmission or physical ground shadow.
 */
function lightTransmission(p, position, light, steps = 128) {
  const segment = shell(p, position, light);
  if (segment.ground) {
    return [0, 0, 0];
  }
  return transmission(p, position, light, segment.end, steps);
}

/** High-sample polar/azimuth tensor quadrature, not the WGSL Fibonacci directions.
 * @param {object} p Medium data.
 * @param {number} height Km height.
 * @param {number} cosine Light zenith cosine.
 * @param {object} [quality] Oracle sample counts, unrelated to production presets.
 * @returns {number[]} Unit-lux isotropic feedback closure.
 */
function multipleScattering(
  p,
  height,
  cosine,
  quality = { polar: 16, azimuth: 16, steps: 128, transmission: 128 },
) {
  const origin = [0, 0, p.bottomRadius + height];
  const light = [Math.sqrt(1 - cosine * cosine), 0, cosine];
  const direct = [0, 0, 0];
  const feedback = [0, 0, 0];
  for (let iz = 0; iz < quality.polar; iz++) {
    const z = -1 + (2 * (iz + 0.5)) / quality.polar;
    for (let ia = 0; ia < quality.azimuth; ia++) {
      const phi = (2 * PI * (ia + 0.5)) / quality.azimuth;
      const s = Math.sqrt(1 - z * z);
      const direction = [s * Math.cos(phi), s * Math.sin(phi), z];
      const segment = shell(p, origin, direction);
      const dt = segment.end / quality.steps;
      const T = [1, 1, 1];
      const L = [0, 0, 0];
      const R = [0, 0, 0];
      for (let j = 0; j < quality.steps; j++) {
        const position = point(origin, direction, (j + 0.5) * dt);
        const d = density(p, length(position) - p.bottomRadius);
        const e = extinction(p, d);
        const sourceT = lightTransmission(
          p,
          position,
          light,
          quality.transmission,
        );
        for (let c = 0; c < 3; c++) {
          const sigma =
            p.rayleighScattering[c] * d[0] + p.mieScattering[c] * d[1];
          const integral = e[c] === 0 ? dt : -Math.expm1(-e[c] * dt) / e[c];
          L[c] += (T[c] * sigma * sourceT[c] * integral) / (4 * PI);
          R[c] += T[c] * sigma * integral;
          T[c] *= Math.exp(-e[c] * dt);
        }
      }
      if (segment.ground) {
        const ground = point(origin, direction, segment.end);
        const cos = Math.max(0, dot(ground, light) / length(ground));
        const sourceT = lightTransmission(
          p,
          ground,
          light,
          quality.transmission,
        );
        for (let c = 0; c < 3; c++) {
          L[c] += (T[c] * p.groundAlbedo[c] * sourceT[c] * cos) / PI;
          R[c] += T[c] * p.groundAlbedo[c];
        }
      }
      for (let c = 0; c < 3; c++) {
        direct[c] += L[c] / (quality.polar * quality.azimuth);
        feedback[c] += R[c] / (quality.polar * quality.azimuth);
      }
    }
  }
  if (feedback.some((value) => value >= 1)) {
    throw new Error("CPU oracle feedback is not convergent.");
  }
  return direct.map((value, c) => value / (1 - feedback[c]));
}

/** Independent high-step AP single-scattering reference; controlled GPU fixtures
 * explicitly supply a black MS input. Normal Scene keeps its computed MS input.
 * @param {object} p Medium data.
 * @param {object} sample Frozen SI test fixture.
 * @param {number} [steps=2048] Reference path integration resolution.
 * @returns {object} Unscaled RGB lux radiance and grey eye transmission.
 */
function aerialPerspective(p, sample, steps = 2048) {
  const h = sample.heightMeters / 1000;
  const mu = sample.cosViewZenith;
  const lightMu = sample.cosLightZenith;
  const origin = [0, 0, p.bottomRadius + h];
  const direction = [Math.sqrt(1 - mu * mu), 0, mu];
  const light = [Math.sqrt(1 - lightMu * lightMu), 0, lightMu];
  const segment = shell(p, origin, direction);
  const distance = Math.max(
    0,
    Math.min(sample.distanceMeters / 1000, segment.end) - segment.entry,
  );
  if (distance === 0 || sample.lux === 0) {
    return {
      radiance: [0, 0, 0],
      greyTransmittance:
        distance === 0
          ? 1
          : transmission(
              p,
              point(origin, direction, segment.entry),
              direction,
              distance,
            ).reduce((a, b) => a + b) / 3,
      segment,
    };
  }
  const dt = distance / steps;
  const T = [1, 1, 1];
  const L = [0, 0, 0];
  const cosine = dot(direction, light);
  const g = p.mieAnisotropy;
  const gg = g * g;
  const phaseR = (3 * (1 + cosine * cosine)) / (16 * PI);
  const phaseM =
    (3 * (1 - gg) * (1 + cosine * cosine)) /
    (8 * PI * (2 + gg) * (1 + gg - 2 * g * cosine) ** 1.5);
  for (let j = 0; j < steps; j++) {
    const position = point(origin, direction, segment.entry + (j + 0.5) * dt);
    const d = density(p, length(position) - p.bottomRadius);
    const e = extinction(p, d);
    const sourceT = lightTransmission(p, position, light, 256);
    for (let c = 0; c < 3; c++) {
      const source =
        sample.lux *
        (p.rayleighScattering[c] * d[0] * phaseR +
          p.mieScattering[c] * d[1] * phaseM) *
        sourceT[c];
      const integral = e[c] === 0 ? dt : -Math.expm1(-e[c] * dt) / e[c];
      L[c] += T[c] * source * integral;
      T[c] *= Math.exp(-e[c] * dt);
    }
  }
  return {
    radiance: L,
    greyTransmittance: T.reduce((a, b) => a + b) / 3,
    segment,
  };
}

/** Diagnostic only: isolates direction quadrature from the independent oracle's
 * production-unrelated polar tensor. Same finite direction definition as the
 * documented current GPU budget, but Float64 high-step source/path integration.
 * @param {object} p Medium km input.
 * @param {number} height Shell km height.
 * @param {number} cosine Source zenith cosine.
 * @param {number} count Direction count under investigation.
 * @returns {number[]} Unit-lux diagnostic response, never normative expectation.
 */
function multipleScatteringDirectionAudit(p, height, cosine, count) {
  const origin = [0, 0, p.bottomRadius + height];
  const light = [Math.sqrt(1 - cosine * cosine), 0, cosine];
  const direct = [0, 0, 0];
  const feedback = [0, 0, 0];
  for (let j = 0; j < count; j++) {
    const z = 1 - (2 * (j + 0.5)) / count;
    const phi = j * 2.399963229728653;
    const s = Math.sqrt(1 - z * z);
    const direction = [s * Math.cos(phi), s * Math.sin(phi), z];
    const segment = shell(p, origin, direction);
    const dt = segment.end / 256;
    const T = [1, 1, 1];
    const L = [0, 0, 0];
    const R = [0, 0, 0];
    for (let i = 0; i < 256; i++) {
      const position = point(origin, direction, (i + 0.5) * dt);
      const d = density(p, length(position) - p.bottomRadius);
      const e = extinction(p, d);
      const sourceT = lightTransmission(p, position, light, 256);
      for (let c = 0; c < 3; c++) {
        const sigma =
          p.rayleighScattering[c] * d[0] + p.mieScattering[c] * d[1];
        const integral = e[c] === 0 ? dt : -Math.expm1(-e[c] * dt) / e[c];
        L[c] += (T[c] * sigma * sourceT[c] * integral) / (4 * PI);
        R[c] += T[c] * sigma * integral;
        T[c] *= Math.exp(-e[c] * dt);
      }
    }
    if (segment.ground) {
      const ground = point(origin, direction, segment.end);
      const cos = Math.max(0, dot(ground, light) / length(ground));
      const sourceT = lightTransmission(p, ground, light, 256);
      for (let c = 0; c < 3; c++) {
        L[c] += (T[c] * p.groundAlbedo[c] * sourceT[c] * cos) / PI;
        R[c] += T[c] * p.groundAlbedo[c];
      }
    }
    for (let c = 0; c < 3; c++) {
      direct[c] += L[c] / count;
      feedback[c] += R[c] / count;
    }
  }
  return direct.map((value, c) => value / (1 - feedback[c]));
}

export {
  shell,
  density,
  extinction,
  transmission,
  lightTransmission,
  multipleScattering,
  aerialPerspective,
  multipleScatteringDirectionAudit,
};
