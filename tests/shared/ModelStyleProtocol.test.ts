import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HIGHLIGHT_STYLE,
  DEFAULT_OUTLINE_STYLE,
  readModelExplodeOptions,
  readModelFeatureStyleEntries,
  readModelFeatureStylePatch,
  readModelStyleTarget,
  readModelStyleTargets,
} from '../../src/shared/protocol/ModelStyleProtocol.js';
import { readSceneCommand, SCENE_PROTOCOL_VERSION } from '../../src/shared/protocol/SceneProtocol.js';
import { readNativeStreamRequest, readNativeStreamResult } from '../../src/shared/nanite/NativeStream.js';

describe('ModelStyleProtocol', () => {
  it('accepts ScenePickResult directly for MZTT and glTF hits', () => {
    const mzttHit = {
      kind: 'mztt' as const,
      modelId: 4,
      component: 17,
      geometry: 9,
      page: 2,
      cluster: 5,
      triangle: 11,
      clusterVertex: 3,
      featureId: 1234,
      sourceMesh: 100,
      sourcePrimitive: 0,
      metadata: { propertyTable: 0, row: 1 },
    };
    const normalizedMztt = readModelStyleTarget(mzttHit);
    assert.deepEqual(normalizedMztt, {
      kind: 'feature',
      modelId: 4,
      featureId: 1234,
      component: 17,
      geometry: 9,
      sourceMesh: 100,
      sourcePrimitive: 0,
    });

    const gltfPrimHit = {
      kind: 'gltf' as const,
      modelId: 7,
      sourceNode: 2,
      sourceMesh: 3,
      sourcePrimitive: 1,
    };
    assert.deepEqual(readModelStyleTarget(gltfPrimHit), {
      kind: 'primitive',
      modelId: 7,
      sourceNode: 2,
      sourceMesh: 3,
      sourcePrimitive: 1,
    });

    const gltfFeatureHit = {
      kind: 'gltf' as const,
      modelId: 7,
      sourceNode: 2,
      sourceMesh: 3,
      sourcePrimitive: 1,
      featureId: 42n,
    };
    assert.deepEqual(readModelStyleTarget(gltfFeatureHit), {
      kind: 'feature',
      modelId: 7,
      featureId: 42,
      sourceNode: 2,
      sourceMesh: 3,
      sourcePrimitive: 1,
    });
  });

  it('enforces defaultModelId inheritance and mismatch rejection', () => {
    const inherited = readModelStyleTarget({ kind: 'feature', featureId: 99 }, 5);
    assert.equal(inherited.modelId, 5);
    assert.throws(() => readModelStyleTarget({ kind: 'feature', modelId: 6, featureId: 99 }, 5), RangeError);
    assert.throws(() => readModelStyleTarget({ kind: 'feature', featureId: 99 }), TypeError);
  });

  it('normalizes color/alpha, highlight, and outline with X-Ray defaults and rejects invalid inputs', () => {
    const p1 = readModelFeatureStylePatch({
      show: true,
      color: [1, 0.2, 0.1, 0.4],
      highlight: true,
      outline: { color: [0, 0.8, 1], width: 3, xray: true, xrayFillAlpha: 0.15 },
    });
    assert.deepEqual(p1.color, [1, 0.2, 0.1]);
    assert.equal(p1.alpha, 0.4);
    assert.deepEqual(p1.highlight, DEFAULT_HIGHLIGHT_STYLE);
    assert.deepEqual(p1.outline, {
      color: [0, 0.8, 1, 1],
      width: 3,
      xray: true,
      occludedColor: [0, 0.8, 1, 0.45],
      xrayDash: true,
      xrayFillAlpha: 0.15,
    });

    const p2 = readModelFeatureStylePatch({
      color: [1, 0, 0, 0.5],
      alpha: 0,
      highlight: false,
      outline: true,
    });
    assert.equal(p2.alpha, 0);
    assert.equal(p2.highlight, null);
    assert.deepEqual(p2.outline, DEFAULT_OUTLINE_STYLE);

    assert.throws(() => readModelFeatureStylePatch({}), TypeError);
    assert.throws(() => readModelFeatureStylePatch({ alpha: 1.5 }), RangeError);
    assert.throws(() => readModelFeatureStylePatch({ alpha: -0.1 }), RangeError);
    assert.throws(() => readModelFeatureStylePatch({ outline: { width: 0 } }), RangeError);
    assert.throws(() => readModelFeatureStylePatch({ outline: { width: 12 } }), RangeError);
    assert.throws(() => readModelFeatureStylePatch({ outline: { xrayFillAlpha: 0.8 } }), RangeError);
    assert.throws(() => readModelFeatureStylePatch({ highlight: { intensity: 99 } }), RangeError);
  });

  it('validates SceneProtocol style commands and NativeStream MZFT batch queries', () => {
    const entries = readModelFeatureStyleEntries([
      { target: { kind: 'component', modelId: 1, component: 3 }, style: { alpha: 0, show: false } },
      { target: { kind: 'model', modelId: 2 }, style: null },
    ]);
    const cmd = readSceneCommand({
      version: SCENE_PROTOCOL_VERSION,
      requestId: 11,
      type: 'setModelFeatureStyles',
      entries,
    });
    assert.equal(cmd.type, 'setModelFeatureStyles');

    const clearCmd = readSceneCommand({
      version: SCENE_PROTOCOL_VERSION,
      requestId: 12,
      type: 'clearModelFeatureStyles',
      modelId: 1,
      targets: readModelStyleTargets([{ kind: 'component', component: 3 }], 1),
    });
    assert.equal(clearCmd.type, 'clearModelFeatureStyles');

    const resolveReq = readNativeStreamRequest({
      action: 'resolveFeatureTargets',
      token: 'tok-1',
      url: 'https://example.test/tile.mzft',
      total: 1024,
      length: 256,
      queries: [
        { kind: 'feature', featureId: 7 },
        { kind: 'primitive', sourceMesh: 2, sourcePrimitive: 1 },
      ],
    });
    assert.equal(resolveReq.action, 'resolveFeatureTargets');

    const pagesReq = readNativeStreamRequest({
      action: 'readFeaturePages',
      token: 'tok-1',
      url: 'https://example.test/tile.mzft',
      total: 1024,
      length: 256,
      pages: [{ geometry: 4, page: 0, set: 0 }],
    });
    assert.equal(pagesReq.action, 'readFeaturePages');

    const ab = new ArrayBuffer(16);
    const pagesRes = readNativeStreamResult({
      kind: 'featurePages',
      pages: [
        {
          geometry: 4,
          page: 0,
          set: 0,
          version: 2,
          localCount: 10,
          bytes: ab,
          constantLocalId: undefined,
        },
      ],
    });
    assert.equal(pagesRes.kind, 'featurePages');
  });

  it('normalizes per-feature transform overrides and GPU explode options', () => {
    const trs = readModelFeatureStylePatch({
      transform: { translation: [10, -5, 25], rotation: [0, 0, Math.PI / 4], scale: 1.5 },
    });
    assert.deepEqual(trs.transform, {
      kind: 'trs',
      translation: [10, -5, 25],
      rotation: [0, 0, Math.PI / 4],
      scale: [1.5, 1.5, 1.5],
    });

    // Column-major 4x4 translation (1,2,3) -> row-major 3x4 rows
    const colMajor = [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      1, 2, 3, 1,
    ];
    const matPatch = readModelFeatureStylePatch({ transform: { matrix: colMajor } });
    assert.deepEqual(matPatch.transform, {
      kind: 'matrix',
      rows: [1, 0, 0, 1, 0, 1, 0, 2, 0, 0, 1, 3],
    });
    assert.throws(() => readModelFeatureStylePatch({ transform: { matrix: colMajor, translation: [1, 0, 0] } }), TypeError);
    assert.throws(() => readModelFeatureStylePatch({ transform: {} }), TypeError);

    // Worker RPC round-trip idempotency: re-validating normalized patches must preserve identical output.
    assert.deepEqual(readModelFeatureStylePatch(structuredClone(trs)), trs);
    assert.deepEqual(readModelFeatureStylePatch(structuredClone(matPatch)), matPatch);

    const explode = readModelExplodeOptions({
      enabled: true,
      progress: 0.65,
      radius: 180,
      mode: 'spiral',
      origin: [100, 200, 300],
      modelIds: [1, 2],
    });
    assert.equal(explode?.enabled, true);
    assert.equal(explode?.mode, 'spiral');
    assert.equal(explode?.progress, 0.65);
    assert.ok(Math.abs((explode?.spin ?? 0) - Math.PI * 2) < 1e-9);
    assert.equal(readModelExplodeOptions(null), null);
    assert.throws(() => readModelExplodeOptions({ enabled: true, progress: 1.5 }), RangeError);
    assert.throws(() => readModelExplodeOptions({ enabled: true, mode: 'unknown' }), TypeError);

    const explodeCmd = readSceneCommand({
      version: SCENE_PROTOCOL_VERSION,
      requestId: 13,
      type: 'setModelExplodeEffect',
      options: explode,
    });
    assert.equal(explodeCmd.type, 'setModelExplodeEffect');
  });
});
