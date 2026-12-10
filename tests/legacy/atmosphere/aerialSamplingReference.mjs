// Independent original physical-distance/guard/filter reference bodies. Apache-2.0.
import {shell} from "./atmosphereCpuReference.mjs";
const vectorMembers=["radii","rayleigh","mieScatter","mieExtinction","absorption","ozone","groundAlbedo","observer","mapScale","localUp","localX","localY","sunDirectionLux","sunColor","moonDirectionLux","moonColor","viewport","dispatch","display","colorBalance","displayOptions","background","solarGlow","aerialPerspective"];
const size = [32, 18, 24];
const fineSize = [40, 26, 30];
const tolerance = 0.0001;
const p = { bottomRadius: 6360, atmosphereHeight: 60 };
const queries = [
  [0.27, 0.501, 100000],
  [0.5, 0.501, 100000],
  [0.73, 0.501, 100000],
  [0.5, 0.49, 50000],
  [0.5, 0.51, 50000],
  [0.5, 0.8, 1000],
  [0.5, 0.3, 0],
  [0.5, 0.3, 0.1],
  [0.5, 0.3, 1],
  [0.5, 0.3, 1000],
  [0.5, 0.3, 100000],
  [0.5, 0.3, 2000000],
];
// Retain every original query and add clipping/guard/extreme-distance probes.
const edgeQueries = [0, 0.5, 1].flatMap((u) =>
  [0, 0.0001, 0.18, 0.32, 0.68, 0.82, 0.9999, 1].flatMap((v) =>
    [0, 2000000].map((depth) => [u, v, depth]),
  ),
);
const allQueries = [...queries, ...edgeQueries];

/** Multiplies one explicit column-major Float64 fixture matrix.
 * @param {number[]} m Literal matrix. @param {number[]} a Input vec4.
 * @returns {number[]} Product; no production ray/reconstruction helper is used.
 * @private
 */
function _multiply(m, a) {
  return [0, 1, 2, 3].map(
    (i) => m[i] * a[0] + m[i + 4] * a[1] + m[i + 8] * a[2] + m[i + 12] * a[3],
  );
}

/** Builds explicit metre-space perspective/orthographic test uniforms.
 * @param {boolean} orthographic Whether to use a finite orthographic projection.
 * @returns {object} Original packer values with literal geometric inputs.
 * @private
 */
function _values(orthographic, height = 1) {
  const angle = height === 1 ? Math.PI / 180 : Math.PI / 4;
  const s = Math.sin(angle),
    c = Math.cos(angle);
  const tan = Math.tan(Math.PI / 6);
  return {
    ...Object.fromEntries(vectorMembers.map((name) => [name, [0, 0, 0, 0]])),
    radii: [p.bottomRadius, p.bottomRadius + p.atmosphereHeight, 8, 1.2],
    observer: [0, 0, p.bottomRadius + height, height],
    mapScale: [0.001, 0.001, 0.001, 0],
    aerialPerspective: [2000000, 0, 0.18, 65536],
    displayOptions: [0, 0, orthographic ? 1 : 0, 0],
    inverseViewRotation: [1, 0, 0, 0, 0, s, c, 0, 0, -c, s, 0, 0, 0, 0, 1],
    inverseProjection: orthographic
      ? [250, 0, 0, 0, 0, 250, 0, 0, 0, 0, 39999999, 0, 0, 0, -40000000, 1]
      : [1.6 * tan, 0, 0, 0, 0, tan, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0],
  };
}

/** Computes fixture rays independently in Float64 from explicit matrices.
 * @param {object} values Literal matrices and observer.
 * @param {number[]} uv Normalized point.
 * @returns {{origin:number[],direction:number[],plane:number[]}} Ray and view-depth plane normal.
 * @private
 */
function _ray(values, uv) {
  const e = _multiply(values.inverseProjection, [
    2 * uv[0] - 1,
    1 - 2 * uv[1],
    1,
    1,
  ]);
  const near = e.slice(0, 3).map((v) => v / e[3]);
  const ortho = values.displayOptions[2] === 1;
  const delta = _multiply(values.inverseViewRotation, [
    ...(ortho ? [0, 0, -1] : near),
    0,
  ])
    .slice(0, 3)
    .map((v, i) => v * values.mapScale[i]);
  const length = Math.hypot(...delta);
  const lateral = ortho
    ? _multiply(values.inverseViewRotation, [near[0], near[1], 0, 0])
        .slice(0, 3)
        .map((v, i) => v * values.mapScale[i])
    : [0, 0, 0];
  return {
    origin: values.observer.slice(0, 3).map((v, i) => v + lateral[i]),
    direction: delta.map((v) => v / length),
    plane: _multiply(values.inverseViewRotation, [0, 0, -1, 0])
      .slice(0, 3)
      .map((v, i) => v / values.mapScale[i]),
  };
}

/** Finds forward sphere tangents by independent Float64 bracketing, not WGSL's polynomial.
 * Modification: Codex, 2026-10-10 — cover warped columns, camera roll and orthographic origins.
 * @param {object} values Literal observer and projection/view matrices.
 * @param {number} u Screen column.
 * @returns {number[]} [nearest screen-y tangent, valid flag], with the documented endpoint clamp.
 * @private
 */
function _horizon(values, u) {
  const discriminant = (y) => {
    const ray = _ray(values, [u, y]);
    const b = ray.origin.reduce((sum, v, i) => sum + v * ray.direction[i], 0);
    const radius = Math.hypot(...ray.origin);
    return b * b - (radius - p.bottomRadius) * (radius + p.bottomRadius);
  };
  const roots = [];
  let previous = discriminant(0);
  for (let i = 1; i <= 256; i++) {
    const value = discriminant(i / 256);
    if (value * previous <= 0) {
      let a = (i - 1) / 256,
        b = i / 256,
        da = previous;
      for (let j = 0; j < 40; j++) {
        const m = (a + b) / 2,
          dm = discriminant(m);
        if (dm * da <= 0) {
          b = m;
        } else {
          a = m;
          da = dm;
        }
      }
      const y = (a + b) / 2,
        ray = _ray(values, [u, y]);
      if (ray.origin.reduce((sum, v, c) => sum + v * ray.direction[c], 0) < 0) {
        roots.push(y);
      }
    }
    previous = value;
  }
  roots.sort((a, b) => Math.abs(a - 0.5) - Math.abs(b - 0.5));
  return roots.length
    ? [Math.min(0.9999, Math.max(0.0001, roots[0])), 1]
    : [0.5, 0];
}

/** Maps one physical screen row to the independently derived tangent-concentrated lattice.
 * @param {number[]} horizon Tangent/valid tuple.
 * @param {number} row Normalized texture row.
 * @returns {number} Actual normalized screen y.
 * @private
 */
function _screenY(horizon, row) {
  if (!horizon[1]) {
    return row;
  }
  const s = 2 * row - 1;
  return s >= 0
    ? horizon[0] + (1 - horizon[0]) * s * s
    : horizon[0] * (1 - s * s);
}

/** Computes the inverse lattice row and high-only replacement weight independently.
 * @param {number[]} horizon Tangent/valid tuple.
 * @param {number} y Normalized screen row.
 * @returns {{row:number,weight:number}} Physical inverse coordinate and smooth replacement weight.
 * @private
 */
function _lattice(horizon, y) {
  const d = y - horizon[0];
  const row = !horizon[1]
    ? y
    : d >= 0
      ? 0.5 + 0.5 * Math.sqrt(Math.min(1, d / (1 - horizon[0])))
      : 0.5 - 0.5 * Math.sqrt(Math.min(1, -d / horizon[0]));
  const t = Math.min(1, Math.max(0, (Math.abs(d) - 0.09) / 0.09));
  return { row, weight: horizon[1] * (1 - t * t * (3 - 2 * t)) };
}

/** Adds explicit rolled/orthographic fixtures without changing any original scenario.
 * @param {boolean} orthographic Projection kind.
 * @param {number} height Observer height in kilometres.
 * @param {number} roll Degrees around the eye-space viewing axis.
 * @returns {object} Warped values with a horizon crossing visible in the finite orthographic view.
 * @private
 */
function _warpedValues(orthographic, height, roll) {
  const values = _values(orthographic, height),
    angle = (roll * Math.PI) / 180;
  const rotation = [
    Math.cos(angle),
    Math.sin(angle),
    0,
    0,
    -Math.sin(angle),
    Math.cos(angle),
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
  ];
  values.inverseViewRotation = [0, 1, 2, 3].flatMap((column) =>
    _multiply(
      values.inverseViewRotation,
      rotation.slice(column * 4, column * 4 + 4),
    ),
  );
  if (orthographic) {
    const halfHeight = height === 1 ? 4000 : 2000000;
    values.inverseProjection[0] = halfHeight * 1.6;
    values.inverseProjection[5] = halfHeight;
  }
  values.aerialPerspective[1] = 1;
  return values;
}

/** Constructs a synthetic cumulative-distance LUT from independent sphere roots.
 * @param {object} values Explicit geometric input.
 * @returns {Float32Array} Linear RGBA field on the documented squared lattice.
 * @private
 */
function _data(values) {
  const data = new Float32Array(size[0] * size[1] * size[2] * 4);
  for (let y = 0; y < size[1]; y++) {
    for (let x = 0; x < size[0]; x++) {
      const ray = _ray(values, [x / (size[0] - 1), y / (size[1] - 1)]);
      const segment = shell(p, ray.origin, ray.direction);
      for (let z = 0; z < size[2]; z++) {
        // Independent cumulative linear field on shared camera-depth nodes,
        // clipped at real entry/ground before encoding a controlled texel.
        const depth = values.aerialPerspective[0] * (z / (size[2] - 1)) ** 2;
        const rayDistance =
          depth /
          ray.plane.reduce((sum, n, i) => sum + n * ray.direction[i], 0);
        const distance = Math.max(
          0,
          Math.min(segment.end, rayDistance) - segment.entry,
        );
        const offset = ((z * size[1] + y) * size[0] + x) * 4;
        data.set(
          [distance * 0.001, distance * 0.002, distance * 0.003, 1],
          offset,
        );
      }
    }
  }
  return data;
}

/** Evaluates the analytic linear field at a common view-depth plane.
 * @param {object} values Explicit geometric input.
 * @param {number[]} query UV and positive EC view distance in metres.
 * @param {boolean} oldMapping Whether to evaluate the rejected shared-fraction mapping.
 * @returns {number[]} Independent bilinear physical-distance RGBA expectation.
 * @private
 */
function _expected(values, query, oldMapping) {
  const xy = [query[0] * (size[0] - 1), query[1] * (size[1] - 1)];
  const low = xy.map(Math.floor),
    f = xy.map((v, i) => v - low[i]);
  const central = _ray(values, query);
  const centralSegment = shell(p, central.origin, central.direction);
  const centralDistance =
    query[2] /
    central.plane.reduce((sum, n, i) => sum + n * central.direction[i], 0);
  const centralFraction = Math.max(
    0,
    Math.min(
      1,
      (centralDistance - centralSegment.entry) /
        (centralSegment.end - centralSegment.entry),
    ),
  );
  let total = 0;
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      const point = [
        Math.min(low[0] + x, size[0] - 1),
        Math.min(low[1] + y, size[1] - 1),
      ];
      const ray = _ray(values, [
        point[0] / (size[0] - 1),
        point[1] / (size[1] - 1),
      ]);
      const segment = shell(p, ray.origin, ray.direction);
      const distance =
        query[2] /
        ray.plane.reduce((sum, n, i) => sum + n * ray.direction[i], 0);
      const bounded = oldMapping
        ? centralFraction * (segment.end - segment.entry)
        : Math.max(
            0,
            Math.min(segment.end - segment.entry, distance - segment.entry),
          );
      total += bounded * (x ? f[0] : 1 - f[0]) * (y ? f[1] : 1 - f[1]);
    }
  }
  return [total * 0.001, total * 0.002, total * 0.003, 1];
}

/** Evaluates binary-exact half texels using independent physical sphere roots.
 * Modification: Codex, 2026-10-10 — retain the original 48 full-float analytic
 * coordinate queries/tolerance and additionally test the real filtering path.
 * Binary fractions avoid hiding a coordinate regression behind half quantization.
 * @param {object} values Literal geometry, independent of production WGSL.
 * @param {number[]} query UV and camera depth.
 * Modification: Codex, 2026-10-11 — derive the compact fine domain separately
 * from Float64 sphere roots, including base fallback and guard blending.
 * @param {number[]} [fixtureSize=size] Synthetic texel dimensions.
 * @param {boolean} [compact=false] Whether to model the documented fine layout.
 * @returns {number[]} Expected filtered [x/32,y/32,z/32,1].
 * @private
 */
function _filteredExpected(values, query, fixtureSize = size, compact = false) {
  const column = query[0] * (fixtureSize[0] - 1);
  const lowX = Math.floor(column),
    extent = fixtureSize[2] - 1;
  const a = Math.floor(
      Math.sqrt(
        Math.min(1, Math.max(0, query[2] / values.aerialPerspective[0])),
      ) * extent,
    ),
    b = Math.min(a + 1, extent);
  const result = [0, 0, 0, 1];
  for (let x = 0; x < 2; x++) {
    const ix = Math.min(lowX + x, fixtureSize[0] - 1),
      u = ix / (fixtureSize[0] - 1);
    const horizon =
      compact || values.aerialPerspective[1] ? _horizon(values, u) : [0.5, 0];
    const xWeight = x ? column - lowX : 1 - (column - lowX);
    // This independent reference never reads a fine column skipped by generation.
    if (compact && !horizon[1]) {
      const base = _filteredExpected(values, query);
      for (let c = 0; c < 3; c++) {
        result[c] += base[c] * xWeight;
      }
      continue;
    }
    const bounds = compact
      ? [
          Math.max(
            0,
            _lattice(horizon, Math.max(0, horizon[0] - 0.18)).row -
              2 / (fixtureSize[1] - 1),
          ),
          Math.min(
            1,
            _lattice(horizon, Math.min(1, horizon[0] + 0.18)).row +
              2 / (fixtureSize[1] - 1),
          ),
        ]
      : [0, 1];
    const rawRow = _lattice(horizon, query[1]).row;
    const row =
        Math.max(
          0,
          Math.min(1, (rawRow - bounds[0]) / (bounds[1] - bounds[0])),
        ) *
        (fixtureSize[1] - 1),
      lowY = Math.floor(row);
    const yA = _screenY(
        horizon,
        bounds[0] + ((bounds[1] - bounds[0]) * lowY) / (fixtureSize[1] - 1),
      ),
      yB = _screenY(
        horizon,
        bounds[0] +
          ((bounds[1] - bounds[0]) * Math.min(lowY + 1, fixtureSize[1] - 1)) /
            (fixtureSize[1] - 1),
      );
    const fy = Math.min(
      1,
      Math.max(0, (query[1] - yA) / Math.max(yB - yA, 1e-7)),
    );
    const columnResult = [0, 0, 0];
    for (let y = 0; y < 2; y++) {
      const point = [ix, Math.min(lowY + y, fixtureSize[1] - 1)];
      const ray = _ray(values, [
        u,
        _screenY(
          horizon,
          bounds[0] +
            ((bounds[1] - bounds[0]) * point[1]) / (fixtureSize[1] - 1),
        ),
      ]);
      const segment = shell(p, ray.origin, ray.direction);
      const divisor = ray.plane.reduce(
        (sum, v, i) => sum + v * ray.direction[i],
        0,
      );
      const clip = (d) =>
        Math.max(
          0,
          Math.min(segment.end - segment.entry, d / divisor - segment.entry),
        );
      const da = clip(values.aerialPerspective[0] * (a / extent) ** 2),
        db = clip(values.aerialPerspective[0] * (b / extent) ** 2);
      const weight = Math.min(
        1,
        Math.max(0, (clip(query[2]) - da) / Math.max(db - da, 1e-6)),
      );
      const yWeight = y ? fy : 1 - fy;
      columnResult[0] += (point[0] / 32) * yWeight;
      columnResult[1] += (point[1] / 32) * yWeight;
      columnResult[2] += ((a + (b - a) * weight) / 32) * yWeight;
    }
    if (compact) {
      const pad = (bounds[1] - bounds[0]) / (fixtureSize[1] - 1);
      const left = Math.min(1, Math.max(0, (rawRow - bounds[0]) / pad));
      const right = Math.min(1, Math.max(0, (rawRow - bounds[1] + pad) / pad));
      const coverage =
        left * left * (3 - 2 * left) * (1 - right * right * (3 - 2 * right));
      if (coverage < 1) {
        const base = _filteredExpected(values, query);
        for (let c = 0; c < 3; c++) {
          columnResult[c] = base[c] + (columnResult[c] - base[c]) * coverage;
        }
      }
    }
    for (let c = 0; c < 3; c++) {
      result[c] += columnResult[c] * xWeight;
    }
  }
  return result;
}

/** Packs exact dyadic fractions, not approximate radiance, into IEEE half words.
 * @returns {Uint16Array} x/y/z index fractions and alpha one for every fixture voxel.
 * @private
 */
function _filteredData(fixtureSize = size) {
  const data = new Uint16Array(
    fixtureSize[0] * fixtureSize[1] * fixtureSize[2] * 4,
  );
  for (let z = 0; z < fixtureSize[2]; z++) {
    for (let y = 0; y < fixtureSize[1]; y++) {
      for (let x = 0; x < fixtureSize[0]; x++) {
        const offset = ((z * fixtureSize[1] + y) * fixtureSize[0] + x) * 4;
        [x / 32, y / 32, z / 32, 1].forEach((v, c) => {
          const exponent = Math.floor(Math.log2(v));
          data[offset + c] =
            v === 0
              ? 0
              : ((exponent + 15) << 10) +
                Math.round((v / 2 ** exponent - 1) * 1024);
        });
      }
    }
  }
  return data;
}

/** Exercises the exact production AP sampler on a controlled distance field.
 * No production code generates expected values; perspective, orthographic,
 * ground/sky crossing, near distance, zero and saturated distance are covered.
 * @param {Scene} scene Original Scene; owns the only device/encoder/submit.
 * @param {Function} [renderFrame] Controlled harness's one original frame callback.
 * @returns {Promise<object>} Original 48 full-float coordinate queries plus 48
 * real half-float filtering queries, including the original 24,
 * plus orbital vacuum/entry/ground cases and a rejected-mapping counterexample.
 * Modification: Codex, 2026-10-11 — retain the 48+48+96 original queries and
 * add 576 guard/edge/distance queries plus a wrong-fine-layout counterexample.
 * @throws {Error} Sampling tolerance, original-frame or resource/validation failure.
 */

/** Build every original physical input (4 base +8 warped,60 queries each), outside product execution. */
export function createAerialSamplingFixtures(){
    const inputs = [
      [false, 1],
      [true, 1],
      [false, 400],
      [true, 400],
    ].map(([orthographic, height]) => ({
      orthographic,
      height,
      roll: 0,
      warped: false,
      values: _values(orthographic, height),
    }));
    for (const orthographic of [false, true]) {
      for (const height of [1, 400]) {
        for (const roll of [-20, 25]) {
          inputs.push({
            orthographic,
            height,
            roll,
            warped: true,
            values: _warpedValues(orthographic, height, roll),
          });
        }
      }
    }

return {size,fineSize,queries:allQueries,baseQueryCount:queries.length,scenarios:inputs.map(item=>({...item,data:Array.from(_data(item.values))})),filteredData:Array.from(_filteredData()),fineData:Array.from(_filteredData(fineSize))};
}
/** Evaluate all original768 comparisons and both rejected mappings with their unchanged1e-4 tolerance. */
export function evaluateAerialSampling(actual,fixtures){const scenarios=fixtures.scenarios,textures=actual.outputs.map(data=>({data})),serial=actual.beforeSerial;
    const cases = scenarios.slice(0, 4).flatMap((s, index) =>
      queries.map((query, i) => {
        const actual = textures[index].data.slice(i * 4, (i + 1) * 4);
        const expected = _expected(s.values, query, false),
          rejected = _expected(s.values, query, true);
        const error = Math.max(
          ...actual.map((v, c) => Math.abs(v - expected[c])),
        );
        return {
          orthographic: s.orthographic,
          heightKm: s.height,
          query,
          actual,
          expected,
          rejectedSharedFraction: rejected,
          maxAbsoluteError: error,
          passed: actual.every(Number.isFinite) && error <= tolerance,
        };
      }),
    );
    const counterexampleDifference = Math.max(
      ...cases.map((c) =>
        Math.abs(c.rejectedSharedFraction[0] - c.expected[0]),
      ),
    );
    const filteredCases = scenarios.slice(0, 4).flatMap((s, index) =>
      queries.map((query, i) => {
        const actual = textures[index].data.slice(
          (allQueries.length + i) * 4,
          (allQueries.length + i + 1) * 4,
        );
        const expected = _filteredExpected(s.values, query);
        const maxAbsoluteError = Math.max(
          ...actual.map((v, c) => Math.abs(v - expected[c])),
        );
        return {
          orthographic: s.orthographic,
          heightKm: s.height,
          query,
          actual,
          expected,
          maxAbsoluteError,
          passed:
            actual.every(Number.isFinite) && maxAbsoluteError <= tolerance,
        };
      }),
    );
    const warpedCases = scenarios.flatMap((s, index) =>
      !s.warped
        ? []
        : queries.map((query, i) => {
            const actual = textures[index].data.slice(
              (allQueries.length + i) * 4,
              (allQueries.length + i + 1) * 4,
            );
            const actualFine = textures[index].data.slice(
              (2 * allQueries.length + i) * 4,
              (2 * allQueries.length + i + 1) * 4,
            );
            const actualHorizon = textures[index].data.slice(
              (3 * allQueries.length + i) * 4,
              (3 * allQueries.length + i + 1) * 4,
            );
            const expected = _filteredExpected(s.values, query),
              fine = _filteredExpected(s.values, query, fineSize, true);
            const info = _horizon(s.values, query[0]),
              weight = _lattice(info, query[1]).weight;
            const expectedFine = expected.map(
                (v, c) => v + (fine[c] - v) * weight,
              ),
              expectedHorizon = [...info, weight, 1];
            const maxAbsoluteError = Math.max(
              ...actual.map((v, c) => Math.abs(v - expected[c])),
              ...actualFine.map((v, c) => Math.abs(v - expectedFine[c])),
              ...actualHorizon.map((v, c) => Math.abs(v - expectedHorizon[c])),
            );
            return {
              orthographic: s.orthographic,
              heightKm: s.height,
              rollDegrees: s.roll,
              query,
              actual,
              expected,
              actualFine,
              expectedFine,
              actualHorizon,
              expectedHorizon,
              maxAbsoluteError,
              passed:
                [...actual, ...actualFine, ...actualHorizon].every(
                  Number.isFinite,
                ) && maxAbsoluteError <= tolerance,
            };
          }),
    );
    const compactCases = scenarios.flatMap((s, index) =>
      edgeQueries.map((query, i) => {
        const offset = (2 * allQueries.length + queries.length + i) * 4;
        const actual = textures[index].data.slice(offset, offset + 4);
        const base = _filteredExpected(s.values, query);
        const fine = _filteredExpected(s.values, query, fineSize, true);
        const rejected = _filteredExpected(s.values, query, fineSize, false);
        const weight = _lattice(_horizon(s.values, query[0]), query[1]).weight;
        const expected = base.map((v, c) => v + (fine[c] - v) * weight);
        const rejectedLayout = base.map(
          (v, c) => v + (rejected[c] - v) * weight,
        );
        const maxAbsoluteError = Math.max(
          ...actual.map((v, c) => Math.abs(v - expected[c])),
        );
        return {
          orthographic: s.orthographic,
          heightKm: s.height,
          rollDegrees: s.roll,
          query,
          actual,
          expected,
          rejectedFullScreenFineLayout: rejectedLayout,
          maxAbsoluteError,
          passed:
            actual.every(Number.isFinite) && maxAbsoluteError <= tolerance,
        };
      }),
    );
    const rejectedLayoutDifference = Math.max(
      ...compactCases.flatMap((item) =>
        item.expected.map((v, c) =>
          Math.abs(v - item.rejectedFullScreenFineLayout[c]),
        ),
      ),
    );
    const result = {
      cases,
      filteredCases,
      warpedCases,
      compactCases,
      rejectedLayoutDifference,
      coordinateFormat:
        "rgba32float with production depth-coordinate function and unfiltered controlled reads",
      filteredFormat:
        "rgba16float with exact dyadic texels and exact production sampler",
      tolerance,
      counterexampleDifference,
      originalSubmitObserved: actual.afterSerial > serial,
      extraSubmits: actual.extraSubmits,
      performanceMeasured: false,
      passed:
        actual.afterSerial > serial &&
        cases.length === 48 &&
        cases.every((c) => c.passed) &&
        filteredCases.length === 48 &&
        filteredCases.every((c) => c.passed) &&
        warpedCases.length === 96 &&
        warpedCases.every((c) => c.passed) &&
        compactCases.length === 576 &&
        compactCases.every((c) => c.passed) &&
        rejectedLayoutDifference > tolerance &&
        counterexampleDifference > 0.01,
    };

result.passed&&=actual.extraSubmits===0;return result;
}
