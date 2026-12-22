import assert from 'node:assert/strict';
import { it } from 'node:test';
import { HdrConfiguration } from '../../src/shared/postProcess/HdrConfiguration.js';

/** A normalized candidate already shares unchanged groups; adopting it must not create a second changed-group identity that invalidates later GPU derivation. */
it('retains normalized changed-group identity through adoption and a later exposure-only update', () => {
  const owner = new HdrConfiguration({
    enabled: true,
    pipeline: 'unreal',
    unreal: { output: { displayGamma: 2.4 } },
  });
  const candidate = HdrConfiguration.normalize(
    { unreal: { output: { displayGamma: 2.2 } } },
    owner.getSnapshot()
  );
  owner.adopt(candidate);
  assert.equal(owner.getSnapshot().unreal.output, candidate.unreal.output);
  const exposure = HdrConfiguration.normalize(
    { unreal: { exposure: { compensation: 2 } } },
    owner.getSnapshot()
  );
  assert.equal(exposure.unreal.output, candidate.unreal.output);
  owner.adopt(exposure);
  assert.equal(owner.getSnapshot().unreal.output, candidate.unreal.output);
});
import { Tonemapper } from '../../src/shared/postProcess/Tonemapper.js';

/** Original config1: complete immutable defaults and shared unchanged groups after full wire replacement. */
it('has complete immutable defaults and shares unchanged groups through full replacements', () => {
  const config = new HdrConfiguration();
  const first = config.getSnapshot();
  assert.equal(first.enabled, false);
  assert.equal(first.pipeline, 'unreal');
  assert.equal(first.unreal.exposure.physicalCamera, false);
  assert.equal(first.unreal.exposure.fStop, 11);
  assert.equal(first.unreal.exposure.shutterSpeed, 125);
  assert.equal(first.unreal.exposure.compensation, 0);
  assert.equal(first.cesium.tonemapper, Tonemapper.PBR_NEUTRAL);
  assert.equal(first.cesium.daylightGrade, 0);
  assert.equal(config.update({ cesium: { exposure: 1 } }), false);
  assert.equal(config.getSnapshot(), first);
  assert.equal(config.revision, 0);
  config.update({ unreal: { whiteBalance: { temperature: 3200 } } });
  const warm = config.getSnapshot();
  const wire = JSON.parse(JSON.stringify(warm));
  wire.unreal.exposure.compensation = 2;
  config.adopt(HdrConfiguration.normalize(wire));
  assert.equal(config.getSnapshot().unreal.whiteBalance, warm.unreal.whiteBalance);
  assert.equal(config.getSnapshot().unreal.colorGrading, first.unreal.colorGrading);
  const supplied = [0.8, 0.9, 1];
  config.update({ unreal: { output: { colorScale: supplied } } });
  supplied[0] = 99;
  assert.equal(config.getSnapshot().unreal.output.colorScale[0], 0.8);
  assert.equal(Object.isFrozen(config.getSnapshot().unreal.output.colorScale), true);
});
it('preserves the daylight grade across exposure updates and accepts an ungraded legacy snapshot', () => {
  const owner = new HdrConfiguration({ cesium: { daylightGrade: 0.7 } });
  owner.update({ cesium: { exposure: 1.3 } });
  assert.equal(owner.getSnapshot().cesium.daylightGrade, 0.7);
  const legacy = JSON.parse(JSON.stringify(owner.getSnapshot()));
  delete legacy.cesium.daylightGrade;
  owner.replace(legacy);
  assert.equal(owner.getSnapshot().cesium.daylightGrade, 0);
});
/** Original config2: unsupported algorithms and malformed new inputs fail before publication. */
it('rejects unavailable algorithms and malformed input atomically', () => {
  const config = new HdrConfiguration();
  const before = config.getSnapshot();
  for (const patch of [
    { cesium: { exposure: -1 } },
    { cesium: { gamma: 0 } },
    { cesium: { daylightGrade: -0.1 } },
    { cesium: { daylightGrade: 1.1 } },
    { cesium: { tonemapper: 'x' } },
    { cesium: { white: [0, 1, 1] } },
    { unreal: { exposure: { mode: 'histogram' } } },
    { unreal: { output: { encoding: 'pq' } } },
    { unreal: { output: { lutSize: 64 } } },
    { unreal: { whiteBalance: { temperature: NaN } } },
    { unreal: { film: { toe: 2 } } },
    { unknown: true },
  ]) {
    assert.throws(() => config.update(patch));
    assert.equal(config.getSnapshot(), before);
  }
});
/** Same original replacement/patch semantics, without instantiating the unported legacy Scene shell. */
it('keeps patch versus full replacement and both pipeline parameter groups independent', () => {
  const config = new HdrConfiguration({
    enabled: true,
    cesium: { gamma: 2.4, exposure: 2, tonemapper: 'ACES' },
    unreal: { whiteBalance: { temperature: 3200 } },
  });
  config.update({ pipeline: 'unreal', cesium: { exposure: 3 } });
  assert.equal(config.getSnapshot().cesium.gamma, 2.4);
  assert.equal(config.getSnapshot().unreal.whiteBalance.temperature, 3200);
  config.replace({ cesium: { exposure: 4 } });
  assert.equal(config.getSnapshot().enabled, false);
  assert.equal(config.getSnapshot().cesium.gamma, 2.2);
  assert.equal(config.getSnapshot().cesium.exposure, 4);
  assert.equal(config.getSnapshot().unreal.whiteBalance.temperature, 6500);
});
/** Input capture must not execute accessors or accept undefined, sparse or unfittable f32 data. */
it('captures only data properties and dense numeric vectors at mutation boundaries', () => {
  const config = new HdrConfiguration();
  const before = config.getSnapshot();
  let calls = 0;
  const vector = [1, 1, 1];
  Object.defineProperty(vector, 0, {
    get() {
      calls++;
      return 1;
    },
    enumerable: true,
  });
  for (const value of [
    {
      get cesium() {
        calls++;
        return {};
      },
    },
    { cesium: undefined },
    { cesium: { white: vector } },
    { cesium: { white: new Array(3) } },
    { cesium: { exposure: 1e40 } },
    { cesium: { gamma: 1e-40 } },
    { unreal: { film: { slope: 1e-50 } } },
  ]) {
    assert.throws(() => config.update(value));
  }
  assert.equal(calls, 0);
  assert.equal(config.getSnapshot(), before);
  assert.equal(config.revision, 0);
});
/** All admitted UE fields are retained; future GPU consumers must receive the original complete values and bounds. */
it('preserves every admitted manual SDR group and rejects its actual range failures', () => {
  const config = new HdrConfiguration({
    enabled: true,
    pipeline: 'unreal',
    unreal: {
      exposure: {
        physicalCamera: false,
        fStop: 2,
        shutterSpeed: 120,
        iso: 200,
        lensAttenuation: 0,
        compensation: -2,
      },
      whiteBalance: { temperature: 3200, tint: -0.1, temperatureWhiteBalance: false },
      film: { slope: 1, toe: 0.4, shoulder: 0.2, blackClip: 0.1, whiteClip: 0.1, toneCurveAmount: 0 },
      colorGrading: {
        global: {
          saturation: [0.9, 0.8, 0.7, 1],
          contrast: [1, 1, 1, 1],
          gamma: [1, 1, 1, 1],
          gain: [-1, 1, 1, 1],
          offset: [-0.1, 0, 0.1, 0],
        },
        shadows: { offset: [0, 0.1, 0, 0] },
        midtones: { gain: [1, 1, 1, 2] },
        highlights: { saturation: [1, 1, 1, 0] },
        shadowsMax: 0.1,
        highlightsMin: 0.4,
        highlightsMax: 1.2,
      },
      gamut: { blueCorrection: 0, expandGamut: 0 },
      output: {
        encoding: 'srgb',
        displayGamma: 2.4,
        colorScale: [0.8, 0.9, 1],
        overlay: [1, 0, 0, 0.25],
        polynomial: [0.1, 0.8, -0.1],
        lutSize: 32,
      },
    },
  });
  const value = config.getSnapshot();
  assert.equal(value.unreal.exposure.lensAttenuation, 0);
  assert.equal(value.unreal.colorGrading.global.gain[0], -1);
  assert.equal(value.unreal.output.polynomial[2], -0.1);
  assert.equal(value.unreal.output.lutSize, 32);
  for (const patch of [
    { unreal: { exposure: { compensation: 101 } } },
    { unreal: { whiteBalance: { temperature: 16000 } } },
    { unreal: { whiteBalance: { tint: 2 } } },
    { unreal: { film: { shoulder: 2 } } },
    { unreal: { film: { toneCurveAmount: 2 } } },
    { unreal: { colorGrading: { highlightsMin: 2, highlightsMax: 1 } } },
    { unreal: { gamut: { blueCorrection: 2 } } },
    { unreal: { output: { overlay: [1, 1, 1, 2] } } },
  ]) {
    assert.throws(() => config.update(patch));
    assert.equal(config.getSnapshot(), value);
  }
  assert.equal(
    HdrConfiguration.equals(value, HdrConfiguration.normalize(JSON.parse(JSON.stringify(value)))),
    true
  );
});
