import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  scenePassDefinitions,
  postProcessStageDefinitions,
} from '../../../src/render/pipeline/scenePassDefinitions.js';

const reference = JSON.parse(
  readFileSync('artifacts/migration/frameGraphPlan/reference/originalVocabulary.json', 'utf8')
) as {
  passes: Record<
    string,
    {
      id: string;
      label: string;
      kind: string;
      status: string;
      physicalGroup?: string;
      reads: string[];
      writes: string[];
    }
  >;
  stages: unknown;
};
/** Original first spec: immutable unique semantic identities describe no executable stubs. Current status records MapZeta availability. */
test('keeps unique immutable identities without pretending planned families can execute', () => {
  const ids = new Set<string>();
  assert.ok(Object.isFrozen(scenePassDefinitions));
  assert.equal(Object.keys(scenePassDefinitions).length, 33);
  for (const definition of Object.values(scenePassDefinitions)) {
    assert.equal(ids.has(definition.id), false);
    ids.add(definition.id);
    for (const value of [definition, definition.reads, definition.writes]) {
      assert.ok(Object.isFrozen(value));
    }
    assert.equal('encode' in definition, false);
  }
  assert.equal(scenePassDefinitions.temporal.status, 'planned');
  assert.equal(scenePassDefinitions.gBuffer.status, 'planned');
  assert.equal(scenePassDefinitions.worldGi.status, 'planned');
  assert.notEqual(scenePassDefinitions.sunTransmission.label, scenePassDefinitions.moonTransmission.label);
  assert.equal(scenePassDefinitions.submit.kind, 'boundary');
});
for (const [name, expected] of Object.entries(reference.passes)) {
  /** Independent original roles remain unchanged after ordinary separate HDR/display consumers are connected.
   * 修改信息：Codex，2026-10-30 — compatibility still fuses its path, while the shared vocabulary no longer falsely groups the separate native HDR stages.
   */
  test('retains original pass vocabulary: ' + name, () => {
    const actual = scenePassDefinitions[name as keyof typeof scenePassDefinitions];
    assert.equal(actual.id, expected.id);
    assert.equal(actual.label, expected.label);
    assert.equal(actual.kind, expected.kind);
    assert.equal(actual.referenceStatus, expected.status);
    assert.equal(actual.physicalGroup, expected.physicalGroup);
    assert.deepEqual(actual.reads, expected.reads);
    assert.deepEqual(actual.writes, expected.writes);
  });
}
/** Actual atmosphere/body/HDR/display owners are available; motion, temporal, GBuffer production and GI remain distinct pending features. */
test('reports only the actual MapZeta pass owners as implemented', () => {
  assert.deepEqual(
    Object.entries(scenePassDefinitions)
      .filter(([, value]) => value.status === 'implemented')
      .map(([name]) => name),
    [
      'resourceUpload',
      'imageryReprojection',
      'imageryMipmap',
      'atmosphereMedium',
      'atmosphereView',
      'globeSurface',
      'celestialDraw',
      'sunTransmission',
      'moonTransmission',
      'solarBloom',
      'hdrComposite',
      'displayOutput',
      'submit',
    ]
  );
  assert.deepEqual(
    Object.entries(scenePassDefinitions)
      .filter(([, value]) => value.status === 'partial')
      .map(([name]) => name),
    ['forwardOpaque', 'nativeGeometrySelect', 'occlusion']
  );
  assert.equal(scenePassDefinitions.temporal.referenceStatus, 'partial');
});
/** Original coarse adapters keep exact color/resolution roles; actual records prepare their own concrete stages. */
test('retains exact original coarse postprocess constructor contracts', () => {
  assert.deepEqual(postProcessStageDefinitions, reference.stages);
  assert.ok(Object.isFrozen(postProcessStageDefinitions));
  for (const item of Object.values(postProcessStageDefinitions)) {
    assert.ok(Object.isFrozen(item));
  }
  assert.ok(Object.isFrozen(postProcessStageDefinitions.hdrComposition.reads));
});
