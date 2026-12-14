import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GLOBAL_WEATHER_STATE_SCHEMA,
  GLOBAL_WEATHER_STATE_SCHEMA_V2,
  parseGlobalWeatherStateManifest,
  selectActiveWeatherRegion,
} from '../../src/shared/volume/GlobalWeatherStateManifest.js';

const baseManifestUrl = 'https://cdn.example.com/weather/20261211/gfs.manifest.json';

function validPayload() {
  return {
    schema: GLOBAL_WEATHER_STATE_SCHEMA,
    sourceKind: 'real-nwp',
    sourceLabel: 'NOAA GFS 0.25deg',
    seed: null,
    width: 1440,
    height: 720,
    layer1Scale: {
      precipMaxMmHr: 64,
      precipEncoding: 'log1p',
      lwpMaxKgM2: 2.5,
      lwpEncoding: 'sqrt',
      windAbsMaxMps: 60,
      windEncoding: 'linear',
    },
    frames: [
      {
        timeIso: '2026-12-11T06:00:00Z',
        preview: 'gfs_preview.png',
        layer0: 'gfs_l0.png',
        layer1: 'gfs_l1.png',
        regions: [
          {
            id: 'east-asia-3km',
            boundsDeg: [72, 14, 138, 56],
            featherDeg: 1.5,
            priority: 10,
            width: 2200,
            height: 1400,
            layer0: 'regions/ea_l0.png',
            layer1: 'regions/ea_l1.png',
          },
        ],
      },
    ],
  };
}

test('parseGlobalWeatherStateManifest resolves relative assets and freezes returned contract', () => {
  const manifest = parseGlobalWeatherStateManifest(validPayload(), baseManifestUrl);
  assert.equal(manifest.schema, GLOBAL_WEATHER_STATE_SCHEMA);
  assert.equal(manifest.sourceKind, 'real-nwp');
  assert.equal(manifest.width, 1440);
  assert.equal(manifest.height, 720);
  assert.equal(manifest.frames[0]?.preview, 'https://cdn.example.com/weather/20261211/gfs_preview.png');
  assert.equal(manifest.frames[0]?.layer0, 'https://cdn.example.com/weather/20261211/gfs_l0.png');
  assert.equal(manifest.frames[0]?.layer1, 'https://cdn.example.com/weather/20261211/gfs_l1.png');
  assert.equal(
    manifest.frames[0]?.regions[0]?.layer0,
    'https://cdn.example.com/weather/20261211/regions/ea_l0.png'
  );
  assert.ok(Object.isFrozen(manifest));
  assert.ok(Object.isFrozen(manifest.frames[0]));
  assert.ok(Object.isFrozen(manifest.frames[0]?.regions[0]?.boundsDeg));
});

test('parseGlobalWeatherStateManifest rejects malformed schema, geometry, URLs, duplicates, and getters', () => {
  let getterHits = 0;
  const badGetter = {
    ...validPayload(),
    get sourceLabel(): string {
      getterHits += 1;
      return 'sneaky';
    },
  };
  const cases: unknown[] = [
    null,
    badGetter,
    { ...validPayload(), schema: 'wrong.v0' },
    { ...validPayload(), sourceKind: 'unknown' },
    { ...validPayload(), width: 1440, height: 721 },
    { ...validPayload(), width: 1000, height: 1000 },
    { ...validPayload(), frames: [] },
    { ...validPayload(), extra: true },
    {
      ...validPayload(),
      frames: [{ timeIso: '2026-12-11T06:00:00Z', layer0: 'javascript:alert(1)' }],
    },
    {
      ...validPayload(),
      frames: [
        {
          timeIso: '2026-12-11T06:00:00Z',
          layer0: 'gfs_l0.png',
          regions: [{ id: 'bad', boundsDeg: [130, 10, 120, 40], width: 64, height: 64, layer0: 'r.png' }],
        },
      ],
    },
    {
      ...validPayload(),
      frames: [
        {
          timeIso: '2026-12-11T06:00:00Z',
          layer0: 'gfs_l0.png',
          regions: [
            { id: 'dup', boundsDeg: [10, 10, 20, 20], width: 64, height: 64, layer0: 'a.png' },
            { id: 'dup', boundsDeg: [30, 10, 40, 20], width: 64, height: 64, layer0: 'b.png' },
          ],
        },
      ],
    },
  ];
  for (const item of cases) {
    assert.throws(() => parseGlobalWeatherStateManifest(item, baseManifestUrl), TypeError);
  }
  assert.equal(getterHits, 0);
});

test('selectActiveWeatherRegion honors priority, finer-area tie-breaking, hysteresis, and dateline wrap', () => {
  const manifest = parseGlobalWeatherStateManifest(
    {
      ...validPayload(),
      frames: [
        {
          timeIso: '2026-12-11T06:00:00Z',
          layer0: 'gfs_l0.png',
          regions: [
            {
              id: 'broad',
              boundsDeg: [100, 10, 150, 50],
              featherDeg: 2,
              priority: 10,
              width: 512,
              height: 512,
              layer0: 'b.png',
            },
            {
              id: 'typhoon',
              boundsDeg: [122, 16, 138, 30],
              featherDeg: 1,
              priority: 20,
              width: 512,
              height: 512,
              layer0: 't.png',
            },
            {
              id: 'dateline',
              boundsDeg: [174, -20, 180, -10],
              featherDeg: 1,
              priority: 5,
              width: 512,
              height: 512,
              layer0: 'd.png',
            },
          ],
        },
      ],
    },
    baseManifestUrl
  );
  const regions = manifest.frames[0]!.regions;

  // Above enter altitude (2,800 km): nothing activates.
  assert.equal(selectActiveWeatherRegion(regions, 130, 22, 2_900_000), undefined);
  // Hysteresis keeps currently mounted region resident until exit altitude (3,200 km).
  assert.equal(selectActiveWeatherRegion(regions, 130, 22, 3_050_000, 'typhoon')?.id, 'typhoon');
  assert.equal(selectActiveWeatherRegion(regions, 130, 22, 3_250_000, 'typhoon'), undefined);
  // Inside both overlapping domains below enter altitude: higher priority wins.
  assert.equal(selectActiveWeatherRegion(regions, 130, 22, 1_200_000)?.id, 'typhoon');
  // Outside typhoon margin but inside broad: falls back cleanly to broad.
  assert.equal(selectActiveWeatherRegion(regions, 108, 42, 1_200_000)?.id, 'broad');
  // Across the antimeridian (-177 deg is only 3 deg east of +180 deg, inside the 6 deg enter margin).
  assert.equal(selectActiveWeatherRegion(regions, -177, -15, 800_000)?.id, 'dateline');
});

test('parseGlobalWeatherStateManifest supports v2 MZWX packages, deltaBase keyframes, and resolutionKm', () => {
  const payload = {
    schema: GLOBAL_WEATHER_STATE_SCHEMA_V2,
    sourceKind: 'real-nwp',
    sourceLabel: 'NOAA GFS 0.25deg + HRRR 2.5km',
    seed: null,
    width: 1440,
    height: 720,
    layer1Scale: validPayload().layer1Scale,
    frames: [
      {
        timeIso: '2026-12-14T00:00:00Z',
        resolutionKm: 25,
        preview: 'gfs_t00_preview.mzwx',
        package: 'gfs_t00.mzwx',
        regions: [
          {
            id: 'hrrr-conus',
            boundsDeg: [-120.5, 24.5, -71.5, 48.5],
            featherDeg: 1.5,
            priority: 20,
            width: 1600,
            height: 800,
            resolutionKm: 2.5,
            package: 'hrrr_t00.mzwx',
          },
        ],
      },
      {
        timeIso: '2026-12-14T03:00:00Z',
        resolutionKm: 25,
        package: 'gfs_t01.mzwx',
        deltaBase: 0,
        regions: [
          {
            id: 'hrrr-conus',
            boundsDeg: [-120.5, 24.5, -71.5, 48.5],
            featherDeg: 1.5,
            priority: 20,
            width: 1600,
            height: 800,
            resolutionKm: 2.5,
            package: 'hrrr_t01.mzwx',
            deltaBase: 0,
          },
        ],
      },
    ],
  };

  const manifest = parseGlobalWeatherStateManifest(payload, baseManifestUrl);
  assert.equal(manifest.schema, GLOBAL_WEATHER_STATE_SCHEMA_V2);
  assert.equal(manifest.frames.length, 2);
  assert.equal(manifest.frames[0]?.packageUrl, 'https://cdn.example.com/weather/20261211/gfs_t00.mzwx');
  assert.equal(manifest.frames[0]?.resolutionKm, 25);
  assert.equal(manifest.frames[1]?.deltaBase, 0);
  assert.equal(
    manifest.frames[1]?.regions[0]?.packageUrl,
    'https://cdn.example.com/weather/20261211/hrrr_t01.mzwx'
  );
  assert.equal(manifest.frames[1]?.regions[0]?.deltaBase, 0);
  assert.equal(manifest.frames[1]?.regions[0]?.resolutionKm, 2.5);
});

test('parseGlobalWeatherStateManifest rejects missing package/layer0 and invalid or nested deltaBase references', () => {
  const base = {
    schema: GLOBAL_WEATHER_STATE_SCHEMA_V2,
    sourceKind: 'real-nwp',
    sourceLabel: 'Bad delta cases',
    seed: null,
    width: 1440,
    height: 720,
    layer1Scale: null,
  };
  const badCases: unknown[] = [
    // Neither package nor layer0 present.
    { ...base, frames: [{ timeIso: '2026-12-14T00:00:00Z' }] },
    // deltaBase without package.
    {
      ...base,
      frames: [
        { timeIso: '2026-12-14T00:00:00Z', package: 'k0.mzwx' },
        { timeIso: '2026-12-14T03:00:00Z', layer0: 'a.png', deltaBase: 0 },
      ],
    },
    // Self-referencing / forward deltaBase.
    { ...base, frames: [{ timeIso: '2026-12-14T00:00:00Z', package: 'a.mzwx', deltaBase: 0 }] },
    // Non-integer / string deltaBase.
    {
      ...base,
      frames: [
        { timeIso: '2026-12-14T00:00:00Z', package: 'k0.mzwx' },
        { timeIso: '2026-12-14T03:00:00Z', package: 'p1.mzwx', deltaBase: 'k0.mzwx' },
      ],
    },
    // Nested P -> P delta chain.
    {
      ...base,
      frames: [
        { timeIso: '2026-12-14T00:00:00Z', package: 'k0.mzwx' },
        { timeIso: '2026-12-14T03:00:00Z', package: 'p1.mzwx', deltaBase: 0 },
        { timeIso: '2026-12-14T06:00:00Z', package: 'p2.mzwx', deltaBase: 1 },
      ],
    },
    // Non-positive resolutionKm.
    { ...base, frames: [{ timeIso: '2026-12-14T00:00:00Z', package: 'k0.mzwx', resolutionKm: 0 }] },
    // Region referencing non-existent or mismatched-size keyframe region.
    {
      ...base,
      frames: [
        {
          timeIso: '2026-12-14T00:00:00Z',
          package: 'k0.mzwx',
          regions: [
            { id: 'r0', boundsDeg: [-120, 25, -75, 48], width: 256, height: 128, package: 'r0.mzwx' },
          ],
        },
        {
          timeIso: '2026-12-14T03:00:00Z',
          package: 'k1.mzwx',
          regions: [
            {
              id: 'r0',
              boundsDeg: [-120, 25, -75, 48],
              width: 128,
              height: 64,
              package: 'r1.mzwx',
              deltaBase: 0,
            },
          ],
        },
      ],
    },
  ];
  for (const c of badCases) {
    assert.throws(() => parseGlobalWeatherStateManifest(c, baseManifestUrl), TypeError);
  }
});
