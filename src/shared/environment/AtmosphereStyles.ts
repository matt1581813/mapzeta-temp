// Preset values adapted from accepted Cesium (Apache-2.0); exact SHA in atmosphereMedium/reference.
import type { AtmosphereStyle, AtmosphereVector3 } from './AtmosphereTypes.js';
type StyleRow = [
  AtmosphereVector3,
  number,
  number,
  number,
  number,
  number,
  AtmosphereVector3,
  AtmosphereVector3,
  AtmosphereVector3,
  number,
  number,
];
// Resolved physical/color/solar-source subset of the Apache-2.0 reference presets.
// Source identity/unsupported subset: artifacts/migration/atmosphereMedium/reference/manifest.json and THIRD_PARTY_NOTICES.md.
// Coefficients in these source rows are /km; the public result is SI (/m, metres).
import getAtmosphereSolarGlow from './AtmosphereSolarGlowStyles.js';
const rows: Record<string, StyleRow> = {
  standardEarth: [
    [0.006001717066264499, 0.014303615431000002, 0.03621236971415],
    0.0037734924902400003,
    0.004360480210944,
    0.797,
    8,
    1.2299999999999998,
    [0.00065, 0.001881, 0.000085],
    [0.09755000000000001, 0.09755000000000001, 0.09755000000000001],
    [1, 1, 1],
    1,
    1,
  ],
  threePhysicalReference: [
    [0.005802, 0.013558, 0.0331],
    0.003996,
    0.00444,
    0.8,
    8,
    1.2,
    [0.00065, 0.001881, 0.000085],
    [0.1, 0.1, 0.1],
    [1, 1, 1],
    1,
    1,
  ],
  clearDry: [
    [0.006367225280477184, 0.015501987256320002, 0.0404649203447808],
    0.0025799332985856002,
    0.00298125625614336,
    0.74316,
    8.8,
    0.9560000000000001,
    [0.00065, 0.001881, 0.000085],
    [0.06811199999999999, 0.072369, 0.07662599999999999],
    [0.9687888, 0.99844, 1.06092],
    1.03,
    1.04,
  ],
  humidHaze: [
    [0.00564978505218, 0.013403357452000001, 0.03370413524199999],
    0.005917904087039998,
    0.006854008915353598,
    0.78284,
    8,
    1.8073,
    [0.00065, 0.001881, 0.000085],
    [0.123192, 0.123192, 0.118059],
    [1.0388374, 0.99883, 0.9525119999999999],
    0.96,
    0.95,
  ],
  coldDry: [
    [0.006430338287774016, 0.015714587542720003, 0.0412347160841792],
    0.0016590292991999999,
    0.0019244739870719998,
    0.72224,
    8.6,
    0.8024,
    [0.00065, 0.001881, 0.000085],
    [0.04758, 0.05551, 0.07136999999999999],
    [0.870961, 0.9643255, 1.16368],
    1.06,
    1.02,
  ],
  goldenSunset: [
    [0.005652164649369503, 0.01321579716464, 0.032509769293724795],
    0.005786783907839998,
    0.006770537172172799,
    0.88696,
    8,
    1.3128,
    [0.00078, 0.0021, 0.00008],
    [0.14105, 0.113925, 0.0868],
    [1.1325096000000001, 0.9834362999999999, 0.8028719999999999],
    0.98,
    1.06,
  ],
  cinematicLowSun: [
    [0.005665625728557695, 0.013343401806719998, 0.03318851835659519],
    0.008112342205439996,
    0.009389381881651197,
    0.92556,
    8,
    1.7422000000000002,
    [0.00065, 0.001881, 0.000085],
    [0.137208, 0.11434, 0.091472],
    [1.1512698000000001, 0.9750314, 0.7922839999999999],
    0.96,
    1.08,
  ],
  surveyNeutral: [
    [0.0060445994537698545, 0.014313844399679998, 0.03589580247966719],
    0.0028343618537472,
    0.0032752625865523203,
    0.7249,
    8,
    1.1687999999999998,
    [0.00065, 0.001881, 0.000085],
    [0.072684, 0.072684, 0.072684],
    [1, 1, 1],
    1,
    0.92,
  ],
  nightMoon: [
    [0.006205315913911297, 0.015023270545920002, 0.0389072345905152],
    0.0033359612562432004,
    0.003854888562769921,
    0.8158399999999999,
    8,
    1.2047999999999999,
    [0.00065, 0.001881, 0.000085],
    [0.044418, 0.048456, 0.06057],
    [0.7554611999999999, 0.8563105999999999, 1.1726039999999998],
    1.08,
    0.86,
  ],
  copperHazeSunset: [
    [0.0057217459002335035, 0.013674027194719999, 0.034758655001564796],
    0.0061026265497599996,
    0.0070365937434624,
    0.86896,
    8,
    1.6557199999999999,
    [0.00074, 0.00204, 0.000085],
    [0.123192, 0.10779299999999999, 0.087261],
    [1.0513004000000001, 0.99718, 0.9419519999999999],
    0.953344,
    1.103248,
  ],
  blueGreyAmberDusk: [
    [0.004985407237324799, 0.014739866112, 0.04708554099916801],
    0.00650697670656,
    0.007165329643929601,
    0.82456,
    8.4,
    2.104,
    [0.00018, 0.00012, 0.00001],
    [0.046703999999999996, 0.0482608, 0.046703999999999996],
    [0.8284036, 0.8556914, 1.178076],
    0.9952,
    0.624464,
  ],
  mountainClearBlue: [
    [0.006610973831279999, 0.016766235360000003, 0.0461614603968],
    0.00134254568448,
    0.00158664489984,
    0.70224,
    8.9,
    0.81184,
    [0.00065, 0.001881, 0.000085],
    [0.06495, 0.07361000000000001, 0.09093],
    [0.9288327999999999, 0.9883962000000001, 1.11188],
    1.064448,
    1.12376,
  ],
  polarLowSun: [
    [0.006353714578686048, 0.015469093379040002, 0.040379057280777605],
    0.00213575830272,
    0.0024719679968255998,
    0.77352,
    8.7,
    0.9139,
    [0.00065, 0.001881, 0.000085],
    [0.096912, 0.104988, 0.12114],
    [0.866934, 0.9551904, 1.1574080000000002],
    1.0248,
    1.01528,
  ],
  dreamyBloomSun: [
    [0.005583101398373376, 0.013077868919040002, 0.0322598751155712],
    0.009317558718719999,
    0.0108137695970304,
    0.93684,
    8,
    1.9311999999999998,
    [0.00065, 0.001881, 0.000085],
    [0.16007600000000002, 0.11434, 0.09718900000000001],
    [1.210973, 0.99277, 0.8185479999999999],
    0.815232,
    1.243648,
  ],
};
rows.humidCoastalSunset = rows.copperHazeSunset!;

/** Freezes a detached physical/style data tree.
 * @param value Fixed, acyclic preset tree.
 * @returns Same recursively frozen preset; primitive leaves terminate traversal.
 * @private
 */
function _freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(_freeze);
    Object.freeze(value);
  }
  return value;
}

const styles: Record<string, AtmosphereStyle> = {};
for (const [id, row] of Object.entries(rows)) {
  const [
    rayleigh,
    mie,
    extinction,
    g,
    rayleighHeight,
    mieHeight,
    absorption,
    albedo,
    whiteBalance,
    contrast,
    saturation,
  ] = row;
  styles[id] = _freeze({
    id,
    parameters: {
      bottomRadius: 6360000,
      atmosphereHeight: 60000,
      rayleighScattering: rayleigh.map((value) => value / 1000) as unknown as AtmosphereVector3,
      mieScattering: [mie / 1000, mie / 1000, mie / 1000],
      mieExtinction: [extinction / 1000, extinction / 1000, extinction / 1000],
      absorptionExtinction: absorption.map((value) => value / 1000) as unknown as AtmosphereVector3,
      rayleighScaleHeight: rayleighHeight * 1000,
      mieScaleHeight: mieHeight * 1000,
      mieAnisotropy: g,
      ozoneLowerHeight: 10000,
      ozonePeakHeight: 25000,
      ozoneUpperHeight: 40000,
      groundAlbedo: albedo.slice() as unknown as AtmosphereVector3,
    },
    color: { whiteBalance: whiteBalance.slice() as unknown as AtmosphereVector3, contrast, saturation },
    solarGlow: getAtmosphereSolarGlow(id),
    unsupported: [
      'hdrExposure',
      'tonemapper',
      'solarIrradiance',
      'diskScaling',
      'halo',
      'volume',
      'IBL',
      'clouds',
      'sunGlareBroadBloom',
      'sunEdgeGlowDisplay',
      'sunBloomPreset',
      'horizonWarmth',
      'hazeTint',
      'referenceStyleStrength',
    ],
  });
}
_freeze(styles);
const atmosphereStyleIds = Object.freeze(Object.keys(styles));

/** Resolves physical, display and bounded solar-source subsets of one style.
 * @param {string} id Regular preset ID.
 * @returns {object} Immutable SI/display/source subsets with unsupported source metadata.
 * @throws {TypeError} Unknown or intentionally unsupported style.
 */
function getAtmosphereStyle(id: string): AtmosphereStyle {
  if (!Object.hasOwn(styles, id)) {
    throw new TypeError(`Unsupported atmosphere style: ${id}`);
  }
  return styles[id]!;
}

export { atmosphereStyleIds, getAtmosphereStyle };
