import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_AIR_DENSITY_KG_M3,
  normalizeWindFieldConfiguration,
  SCENE_WIND_UNIFORM_BYTES,
} from '../../../src/shared/wind/WindFieldProtocol.js';
import {
  collectWeatherExchangeTransferables,
  computeMzwxWindQuantizationMetrics,
  DEFAULT_MZWX_WIND_ABS_MAX_MPS,
  readWeatherExchangeEndpoint,
  readWeatherExchangeRequest,
} from '../../../src/shared/wind/WeatherExchangeProtocol.js';
import {
  buildInitialTangentBasis,
  computeParallelTransportBasis,
  ecefToGeodeticRad,
  evaluateAnalyticalWindAtEcef,
  evaluateCycloneWindEcef,
  evaluateLocalVortexWindEnu,
  sampleMzwxWindEcef,
  type MzwxWindLayerInput,
} from '../../../src/shared/wind/WindMath.js';
import { WEATHER_EXCHANGE_VERSION } from '../../../src/shared/volume/WeatherExchangeFormat.js';

const WGS84_A = 6_378_137.0;
const WGS84_B = 6_356_752.314245179;
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);

function geodeticToEcef(lonDeg: number, latDeg: number, altM = 0): readonly [number, number, number] {
  const lon = (lonDeg * Math.PI) / 180;
  const lat = (latDeg * Math.PI) / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return [
    (n + altM) * cosLat * Math.cos(lon),
    (n + altM) * cosLat * Math.sin(lon),
    (n * (1 - WGS84_E2) + altM) * sinLat,
  ];
}

describe('WindFieldProtocol & WeatherExchangeProtocol', () => {
  it('normalizes defaults, preserves fallback fields, and rejects invalid ingress', () => {
    assert.equal(SCENE_WIND_UNIFORM_BYTES, 288);

    const defaults = normalizeWindFieldConfiguration(undefined);
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.qualityTier, 'off');
    assert.equal(defaults.airDensityKgM3, DEFAULT_AIR_DENSITY_KG_M3);
    assert.equal(defaults.bridgeCloudWeather, false);

    const updated = normalizeWindFieldConfiguration(
      {
        enabled: true,
        qualityTier: 'analytical-b',
        customWind: { enabled: true, speedMps: 25, headingDegrees: 45 },
        bridgeCloudWeather: true,
      },
      defaults
    );
    assert.equal(updated.enabled, true);
    assert.equal(updated.qualityTier, 'analytical-b');
    assert.equal(updated.customWind.speedMps, 25);
    assert.equal(updated.bridgeCloudWeather, true);

    const partial = normalizeWindFieldConfiguration(
      {
        groundOffsetM: 42,
        obstacles: [{ id: 'tower', centerEnuM: [0, 0, 264], halfExtentsM: [30, 30, 264], yawRad: 0.25 }],
        visualization: { sliceEnabled: true, sliceAxis: 'xy', minSpeedMps: 3, maxSpeedMps: 50 },
      },
      updated
    );
    assert.equal(partial.enabled, true);
    assert.equal(partial.qualityTier, 'analytical-b');
    assert.equal(partial.groundOffsetM, 42);
    assert.equal(partial.customWind.speedMps, 25);
    assert.equal(partial.bridgeCloudWeather, true);
    assert.equal(partial.obstacles.length, 1);
    assert.equal(partial.obstacles[0]!.id, 'tower');
    assert.equal(partial.visualization.sliceEnabled, true);
    assert.equal(partial.visualization.minSpeedMps, 3);
    assert.equal(partial.visualization.maxSpeedMps, 50);

    assert.throws(
      () => normalizeWindFieldConfiguration({ enabled: true, qualityTier: 'invalid' as never }),
      TypeError
    );
    assert.throws(() => normalizeWindFieldConfiguration({ domainExtentM: [10, 768, 768] }), RangeError);
    assert.throws(
      () =>
        normalizeWindFieldConfiguration({
          cyclones: Array.from({ length: 9 }, (_, i) => ({ longitudeDeg: i, latitudeDeg: 20 })),
        }),
      RangeError
    );
  });

  it('validates WeatherExchange protocol requests, endpoints, transferables, and 6-bit quantization metrics', () => {
    const req = readWeatherExchangeRequest({
      action: 'decode',
      url: 'https://example.com/gfs.mzwx',
      boundsDeg: [-130, 20, -60, 55],
      featherDeg: 4,
      windAbsMaxMps: 60,
    });
    assert.equal(req.action, 'decode');
    assert.equal(req.url, 'https://example.com/gfs.mzwx');
    assert.deepEqual(req.boundsDeg, [-130, 20, -60, 55]);

    assert.throws(() => readWeatherExchangeRequest({ action: 'decode' }), TypeError);
    assert.throws(
      () => readWeatherExchangeRequest({ action: 'decode', url: 'https://a.test/x.mzwx', windAbsMaxMps: 0 }),
      RangeError
    );

    const metrics6 = computeMzwxWindQuantizationMetrics(6, 6, DEFAULT_MZWX_WIND_ABS_MAX_MPS);
    assert.equal(metrics6.quantizationStepMps, 1.905);
    assert.ok(metrics6.effectiveCalmThresholdMps > 1.5 && metrics6.effectiveCalmThresholdMps < 1.8);

    const metrics8 = computeMzwxWindQuantizationMetrics(8, 8, DEFAULT_MZWX_WIND_ABS_MAX_MPS);
    assert.ok(metrics8.quantizationStepMps < 0.5);

    const l0 = new Uint8Array(new ArrayBuffer(4 * 2 * 2));
    const l1 = new Uint8Array(new ArrayBuffer(4 * 2 * 2));
    const endpoint = readWeatherExchangeEndpoint({
      kind: 'decoded',
      url: 'https://example.com/gfs.mzwx',
      header: {
        version: WEATHER_EXCHANGE_VERSION,
        flags: 1,
        hasLayer1: true,
        isDelta: false,
        usesPredictor: false,
        usesDeflateRaw: false,
        predictor: 0,
        channelCount: 8,
        width: 2,
        height: 2,
        quantBits: [6, 6, 6, 5, 6, 6, 6, 6],
        constValues: [0, 0, 0, 0, 0, 0, 0, 0],
        payloadBytes: 32,
      },
      layer0: { width: 2, height: 2, data: l0 },
      layer1: { width: 2, height: 2, data: l1 },
      windAbsMaxMps: 60,
      quantizationStepMps: metrics6.quantizationStepMps,
      effectiveCalmThresholdMps: metrics6.effectiveCalmThresholdMps,
      decodeDurationMs: 12.5,
    });
    const transfers = collectWeatherExchangeTransferables(endpoint);
    assert.equal(transfers.length, 2);
    assert.equal(transfers[0], l0.buffer);
    assert.equal(transfers[1], l1.buffer);
  });
});

describe('WindMath Float64 pole-safe kinematics', () => {
  it('transports tangent basis smoothly across the exact North Pole with zero 180-deg flip', () => {
    const startEcef = geodeticToEcef(0, 80, 0);
    let basis = buildInitialTangentBasis(startEcef);
    let maxOrthoError = 0;
    let maxFlipDeg = 0;

    // 41-step path marching from 80N 0E -> exact 90N -> 80N 180E (0.5 deg per step)
    for (let step = 1; step <= 40; step++) {
      const progress = step / 40;
      const arcDeg = -10 + 20 * progress; // -10 deg to +10 deg across pole
      const latDeg = 90 - Math.abs(arcDeg);
      const lonDeg = arcDeg < 0 ? 0 : 180;
      const nextEcef = geodeticToEcef(lonDeg, latDeg, 0);
      const next = computeParallelTransportBasis(basis, nextEcef);

      const dotEN = Math.abs(
        next.east[0] * next.north[0] + next.east[1] * next.north[1] + next.east[2] * next.north[2]
      );
      const dotEU = Math.abs(
        next.east[0] * next.up[0] + next.east[1] * next.up[1] + next.east[2] * next.up[2]
      );
      const dotNU = Math.abs(
        next.north[0] * next.up[0] + next.north[1] * next.up[1] + next.north[2] * next.up[2]
      );
      maxOrthoError = Math.max(maxOrthoError, dotEN, dotEU, dotNU);

      const eastDot = Math.min(
        1,
        Math.max(
          -1,
          basis.east[0] * next.east[0] + basis.east[1] * next.east[1] + basis.east[2] * next.east[2]
        )
      );
      const flipDeg = (Math.acos(eastDot) * 180) / Math.PI;
      maxFlipDeg = Math.max(maxFlipDeg, flipDeg);

      basis = next;
    }

    assert.ok(maxOrthoError < 1e-12, `Expected orthonormal error < 1e-12, got ${maxOrthoError}`);
    assert.ok(maxFlipDeg < 2.0, `Expected smooth east transport < 2 deg/step across pole, got ${maxFlipDeg}`);
  });

  it('interpolates global MZWX wind across the +/-180 deg date line in 3D ECEF space without discontinuity', () => {
    const width = 36;
    const height = 18;
    const data = new Uint8Array(new ArrayBuffer(width * height * 4));
    // Constant eastward 15 m/s (B lane = round(((15/60)*0.5 + 0.5)*255) = 159), V = 0 (A lane = 128)
    for (let i = 0; i < width * height; i++) {
      data[i * 4 + 2] = 159;
      data[i * 4 + 3] = 128;
    }
    const layer: MzwxWindLayerInput = {
      layer1: { width, height, data },
      windAbsMaxMps: 60,
      quantizationStepMps: 0.47,
      effectiveCalmThresholdMps: 0.4,
      datasetId: 'synthetic-dateline',
    };

    const left = sampleMzwxWindEcef(layer, (30 * Math.PI) / 180, (179.95 * Math.PI) / 180);
    const right = sampleMzwxWindEcef(layer, (30 * Math.PI) / 180, (-179.95 * Math.PI) / 180);
    const jump = Math.hypot(
      left.velocityEcefMps[0] - right.velocityEcefMps[0],
      left.velocityEcefMps[1] - right.velocityEcefMps[1],
      left.velocityEcefMps[2] - right.velocityEcefMps[2]
    );
    assert.ok(jump < 0.05, `Expected continuous 3D ECEF wind across date line, got jump ${jump} m/s`);
  });

  it('evaluates super-typhoon winds > 75 m/s (uncapped by legacy 57.6 m/s) and EF5 local vortex pressure drop', () => {
    const config = normalizeWindFieldConfiguration({
      enabled: true,
      qualityTier: 'analytical-b',
      anchorEcef: geodeticToEcef(116.46, 39.91, 0),
      cyclones: [
        {
          id: 'super-typhoon',
          enabled: true,
          longitudeDeg: 130,
          latitudeDeg: 20,
          radiusOfMaximumWindM: 35_000,
          outerRadiusM: 500_000,
          maximumWindMps: 82,
          upperOutflowScale: 1.0,
        },
      ],
      localVortex: {
        enabled: true,
        kind: 'tornado',
        centerEnuM: [0, 0, 0],
        peakTangentialMps: 105,
        coreRadiusM: 42,
        outerRadiusM: 280,
        ceilingHeightM: 650,
        inflowMps: 20,
        updraftMps: 28,
        spinSign: 1,
      },
    });

    // Sample super-typhoon right at RMW (~0.315 deg north of center)
    const rmwLatRad = (20.315 * Math.PI) / 180;
    const rmwLonRad = (130 * Math.PI) / 180;
    const unitN: readonly [number, number, number] = [
      Math.cos(rmwLatRad) * Math.cos(rmwLonRad),
      Math.cos(rmwLatRad) * Math.sin(rmwLonRad),
      Math.sin(rmwLatRad),
    ];
    const surfaceCyc = evaluateCycloneWindEcef(unitN, 50, config.cyclones[0]!);
    const surfaceSpeed = Math.hypot(surfaceCyc[0], surfaceCyc[1], surfaceCyc[2]);
    assert.ok(surfaceSpeed > 75, `Expected super-typhoon RMW wind > 75 m/s, got ${surfaceSpeed.toFixed(2)}`);

    // Check pole safety on cyclone evaluation
    const poleCyc = evaluateCycloneWindEcef([0, 0, 1], 50, config.cyclones[0]!);
    assert.ok(Number.isFinite(poleCyc[0]) && Number.isFinite(poleCyc[1]) && Number.isFinite(poleCyc[2]));

    // Evaluate EF5 tornado at core radius and at eye center
    const core = evaluateLocalVortexWindEnu([42, 0, 100], 0, 1.225, config.localVortex);
    assert.ok(
      core.velEnuMps[1] > 95,
      `Expected EF5 tangential speed > 95 m/s at RMW, got ${core.velEnuMps[1]}`
    );
    const eye = evaluateLocalVortexWindEnu([0, 0, 100], 0, 1.225, config.localVortex);
    assert.ok(
      eye.pressureDropPa < -5000,
      `Expected strong negative eye pressure drop, got ${eye.pressureDropPa} Pa`
    );

    // Full analytical query near anchor
    const basis = buildInitialTangentBasis(config.anchorEcef);
    const queryPos: readonly [number, number, number] = [
      config.anchorEcef[0] + basis.east[0] * 42 + basis.up[0] * 100,
      config.anchorEcef[1] + basis.east[1] * 42 + basis.up[1] * 100,
      config.anchorEcef[2] + basis.east[2] * 42 + basis.up[2] * 100,
    ];
    const res = evaluateAnalyticalWindAtEcef(queryPos, basis, config);
    assert.ok(res.speedMps > 95);
    assert.ok(res.dynamicPressurePa > 5000);
    assert.equal(ecefToGeodeticRad(config.anchorEcef).heightEllipsoidM < 1, true);
  });
});
