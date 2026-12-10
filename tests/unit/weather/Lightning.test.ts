import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Cartesian3, Ellipsoid } from '@cesium/core';
import { LightningDirector } from '../../../src/render/features/weather/LightningDirector.js';
import { WeatherSystem } from '../../../src/render/features/weather/WeatherSystem.js';
import { WeatherHandle } from '../../../src/main/WeatherHandle.js';
import type { SceneWorkerClient } from '../../../src/main/bridge/SceneWorkerClient.js';
import { readWeatherConfiguration } from '../../../src/shared/weather/WeatherConfiguration.js';
import { weatherPresets, resolveWeatherMaterial } from '../../../src/shared/weather/WeatherPresets.js';
import {
  readSceneMessage,
  readSceneReply,
  SCENE_PROTOCOL_VERSION,
} from '../../../src/shared/protocol/SceneProtocol.js';
import type { WeatherLightningEventDetail } from '../../../src/shared/weather/WeatherTypes.js';
import type { WeatherOperation } from '../../../src/shared/protocol/WeatherProtocol.js';

const camera = new Cartesian3(Ellipsoid.WGS84.maximumRadius + 1000, 0, 0);
const material = resolveWeatherMaterial(weatherPresets.storm, {});
const manual = readWeatherConfiguration({
  enabled: true,
  preset: 'storm',
  lightning: { activity: 0, seed: 17 },
});
const strike = {
  kind: 'ic' as const,
  longitudeDegrees: 0,
  latitudeDegrees: 0,
  altitudeMetres: 5300,
  seed: 0,
  strokes: 3,
};
const chart = new Float32Array(64);
chart[17] = chart[22] = chart[24] = 1;
chart[28] = Ellipsoid.WGS84.maximumRadius;
chart.fill(1, 36, 39);
function rig(seed: number, kind: 'ic' | 'cg') {
  const director = new LightningDirector();
  director.configure(manual, [], 0);
  const receipt = director.trigger({ ...strike, seed, kind }, 0, camera, material);
  director.advance(0.003, camera, 0, 0, material);
  director.pack(chart, 1);
  return { director, receipt, bytes: director.uniform.slice() };
}
test('three finite rigs retain shared branch endpoints and emitter powers in mapped metres; CG meets the ellipsoid', () => {
  for (const [kind, seed, segments, nodes] of [
    ['ic', 0, 64, 5],
    ['ic', 1, 57, 5],
    ['cg', 0, 64, 6],
  ] as const) {
    const { director, receipt, bytes } = rig(seed, kind);
    assert.deepEqual([director.activeChannels, director.activeNodes], [segments, nodes]);
    assert.deepEqual([...new Uint32Array(bytes.buffer, 0, 2)], [segments, nodes]);
    const ends = new Set<string>();
    let shared = 0;
    let lowest = Infinity;
    for (let i = 8; i < 8 + segments * 8; i += 8) {
      const start = Array.from(bytes.subarray(i, i + 3)).join(',');
      if (ends.has(start)) {
        shared++;
      }
      ends.add(Array.from(bytes.subarray(i + 4, i + 7)).join(','));
      assert.ok(bytes[i + 3]! > 0 && bytes[i + 7]! > 0);
      lowest = Math.min(lowest, bytes[i + 2]!, bytes[i + 6]!);
    }
    assert.ok(shared > segments * 0.85);
    for (let i = 520; i < 520 + nodes * 8; i += 8) {
      assert.ok(bytes[i + 3]! > 0 && bytes[i + 4]! > 0);
    }
    if (kind === 'cg') {
      assert.equal(receipt.altitudeMetres, 0);
      assert.ok(Math.abs(lowest) < 5);
    } else {
      assert.equal(receipt.altitudeMetres, 5300);
      assert.ok(lowest > material.cloudBaseAltitudeMetres && lowest < receipt.altitudeMetres);
    }
    assert.ok(Math.abs(receipt.distanceToCameraMetres - (kind === 'cg' ? 1000 : 4300)) < 0.01);
    assert.equal(receipt.thunderDelaySeconds, receipt.distanceToCameraMetres / 343);
  }
  assert.deepEqual(rig(4, 'ic').bytes, rig(4, 'ic').bytes);
  assert.notDeepEqual(rig(4, 'ic').bytes, rig(6, 'ic').bytes);
});
test('three return strokes rise, decay, re-illuminate and ultimately emit zero nodes and segments', () => {
  const { director } = rig(0, 'ic');
  const power = (t: number) => {
    director.advance(t, camera, 0, 0, material);
    return director.pulse;
  };
  assert.ok(power(0.003) > 0.99);
  assert.ok(power(0.056) < 0.02);
  assert.ok(Math.abs(power(0.063) - 0.78) < 0.001);
  assert.ok(Math.abs(power(0.123) - 0.78 ** 2) < 0.001);
  assert.equal(power(0.181), 0);
  director.pack(chart, 1);
  assert.deepEqual([...new Uint32Array(director.uniform.buffer, 0, 2)], [0, 0]);
  assert.equal(power(100), 0);
});
test('ground strikes fork into connected smaller branches, vary their topology by seed and reuse the path on a return stroke', () => {
  const topologies = new Set<string>();
  for (const seed of [0, 1, 7, 23, 37, 89]) {
    const { director, bytes } = rig(seed, 'cg');
    assert.deepEqual(rig(seed, 'cg').bytes, bytes);
    const outgoing = new Map<string, string[]>();
    const incoming = new Set<string>();
    const heights = new Map<string, number>();
    const edges: [string, string, number][] = [];
    for (let i = 8; i < 520; i += 8) {
      const a = bytes.slice(i, i + 3).join(',');
      const b = bytes.slice(i + 4, i + 7).join(',');
      assert.ok(!incoming.has(b));
      incoming.add(b);
      const children = outgoing.get(a) ?? [];
      children.push(b);
      outgoing.set(a, children);
      heights.set(b, bytes[i + 6]!);
      edges.push([a, b, i]);
    }
    const roots = [...outgoing.keys()].filter((k) => !incoming.has(k));
    assert.equal(roots.length, 1);
    function shape(p: string): string {
      const children = outgoing.get(p) ?? [];
      if (!children.length) {
        return 'x';
      }
      const key = children.map(shape).sort().join('');
      return children.length === 1 ? key : '(' + key + ')';
    }
    topologies.add(shape(roots[0]!));
    const tips = edges.filter(([, b]) => !outgoing.has(b));
    const ground = tips.filter(([, b]) => Math.abs(heights.get(b)!) < 5);
    assert.equal(ground.length, 1);
    assert.ok(tips.length >= 5);
    const side = tips.find(([, b]) => heights.get(b)! > 20)![2];
    const trunk = ground[0]![2];
    const peakRatio = bytes[side + 3]! / bytes[trunk + 3]!;
    director.advance(0.028, camera, 0, 0, material);
    director.pack(chart, 1);
    assert.ok(director.uniform[side + 3]! / director.uniform[trunk + 3]! < peakRatio * 0.55);
    director.advance(0.063, camera, 0, 0, material);
    director.pack(chart, 1);
    for (const [, , i] of edges) {
      assert.deepEqual(director.uniform.slice(i, i + 3), bytes.slice(i, i + 3));
      assert.deepEqual(director.uniform.slice(i + 4, i + 7), bytes.slice(i + 4, i + 7));
    }
    assert.ok(director.uniform[trunk + 3]! > bytes[trunk + 3]! * 0.7);
  }
  assert.ok(topologies.size > 1);
});
test('a manual strike accepted immediately after a backward seek starts on the new clock epoch', () => {
  const { director } = rig(0, 'ic');
  director.advance(20, camera, 0, 0, material);
  director.trigger(strike, 1, camera, material);
  director.advance(1.003, camera, 0, 0, material);
  assert.equal(director.activeNodes, 5);
  assert.ok(director.pulse > 0.999);
});
test('automatic scheduling is seeded, observes storm-cell activity and deactivates on disable', () => {
  const events = (seed: number) => {
    const d = new LightningDirector();
    const recorded = [];
    d.configure(
      readWeatherConfiguration({
        enabled: true,
        preset: 'clear',
        lightning: { activity: 1, intraCloudRatio: 0, seed },
      }),
      [],
      0
    );
    for (let t = 0; t < 60; t += 0.1) {
      const event = d.advance(t, camera, 179.99, 88, material);
      if (event) {
        recorded.push(event);
      }
    }
    assert.ok(recorded.length > 2);
    assert.ok(recorded.every((e) => e.kind === 'cg' && Math.abs(e.longitudeDegrees) <= 180));
    d.configure(readWeatherConfiguration({ enabled: false }), [], 60);
    assert.equal(d.activeNodes, 0);
    assert.throws(() => d.trigger(strike, 60, camera, material));
    return recorded;
  };
  assert.deepEqual(events(5), events(5));
  assert.notDeepEqual(events(5), events(6));
});
test('manual receipt and unsolicited event cross the real protocol readers and facade exactly once', async () => {
  const transport = new EventTarget();
  const system = new WeatherSystem(undefined, (detail) => {
    const reply = readSceneReply(structuredClone({ type: 'lightning', lightning: detail }));
    assert.equal(reply.type, 'lightning');
    transport.dispatchEvent(new CustomEvent('lightning', { detail: reply.lightning }));
  });
  system.configure(manual);
  const bridge = Object.assign(transport, {
    async triggerWeatherLightning(op: WeatherOperation) {
      const message = readSceneMessage({ requestId: 3, version: SCENE_PROTOCOL_VERSION, ...op });
      assert.equal(message.type, 'triggerLightning');
      return system.triggerLightning(message.request, camera);
    },
  });
  const facade = new WeatherHandle(bridge as unknown as SceneWorkerClient);
  const events: WeatherLightningEventDetail[] = [];
  facade.addEventListener('lightning', (e) =>
    events.push((e as CustomEvent<WeatherLightningEventDetail>).detail)
  );
  const receipt = await facade.triggerLightning(strike);
  assert.deepEqual(events, [receipt]);
  assert.equal(receipt.thunderDelaySeconds, receipt.distanceToCameraMetres / 343);
  for (const bad of [
    { strikeId: 1.5 },
    { kind: 'unknown' },
    { thunderDelaySeconds: 0 },
    { peakPowerScale: 13 },
    { distanceToCameraMetres: NaN },
  ]) {
    assert.throws(() => readSceneReply({ type: 'lightning', lightning: { ...receipt, ...bad } }));
  }
  await assert.rejects(facade.triggerLightning({ ...strike, strokes: 5 }));
  assert.equal(events.length, 1);
  facade.destroy();
  system.triggerLightning(strike, camera);
  assert.equal(events.length, 1);
});
test('the shipped local network is byte-identical to the calibrated teacher asset with exactly two padding floats', async () => {
  const dir = 'src/render/features/volume/clouds/assets/';
  const [bytes, teacher, manifest] = await Promise.all([
    readFile(dir + 'local_student_v1.bin'),
    readFile('.ai/subagents_tasks/2026-12-01/teacher-clouds-6styles/neural-local-lighting/weights.bin'),
    readFile(dir + 'sources.json', 'utf8'),
  ]);
  assert.equal(bytes.length, 2000);
  assert.deepEqual(bytes, teacher);
  assert.ok(
    JSON.parse(manifest).assets.some(
      (a: { path: string; bytes: number }) => a.path.endsWith('local_student_v1.bin') && a.bytes === 2000
    )
  );
  const values = Float32Array.from({ length: 500 }, (_, i) => bytes.readFloatLE(4 * i));
  assert.ok(values.every(Number.isFinite));
  assert.deepEqual(Array.from(values.slice(498)), [0, 0]);
});
