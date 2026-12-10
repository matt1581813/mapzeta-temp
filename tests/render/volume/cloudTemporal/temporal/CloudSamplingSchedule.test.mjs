import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudTemporalOffset, cloudTemporalNoiseSlice, CLOUD_TEMPORAL_PERIOD } from '../../../../../src/render/features/volume/clouds/CloudBayerSampling.ts';

test('every 16-frame cycle samples all output subpixels exactly once', () => {
  for (let cycle = 0; cycle < 64; cycle++) {
    const seen = new Set();
    for (let frame = 0; frame < 16; frame++) {
      const [x,y] = cloudTemporalOffset(cycle * 16 + frame);
      seen.add(y * 4 + x);
    }
    assert.equal(seen.size, 16);
  }
});

test('every output pixel sees all STBN slices and all scene jitter phases', () => {
  const noise = Array.from({length:16},()=>new Set());
  const jitter = Array.from({length:16},()=>new Set());
  for (let frame = 0; frame < CLOUD_TEMPORAL_PERIOD; frame++) {
    const [x,y] = cloudTemporalOffset(frame);
    noise[y*4+x].add(cloudTemporalNoiseSlice(frame));
    jitter[y*4+x].add(frame % 8);
  }
  for (let pixel = 0; pixel < 16; pixel++) {
    assert.equal(noise[pixel].size,64);
    assert.equal(jitter[pixel].size,8);
  }
});

test('schedule repeats at its bounded period and reuses stored offsets', () => {
  for(let frame=0;frame<CLOUD_TEMPORAL_PERIOD;frame++) {
    assert.strictEqual(cloudTemporalOffset(frame),cloudTemporalOffset(frame+CLOUD_TEMPORAL_PERIOD));
    assert.equal(cloudTemporalNoiseSlice(frame),cloudTemporalNoiseSlice(frame+CLOUD_TEMPORAL_PERIOD));
  }
});
