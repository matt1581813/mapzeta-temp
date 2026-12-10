import test from 'node:test';
import assert from 'node:assert/strict';
import { ShaderDiagnosticError } from '../../../../../src/render/gpu/shaders/ShaderDiagnostic.ts';
import { createFixtureFailure } from '../../../../browser/cloudTemporal/temporal/fixtureResult.mjs';

test('preserves an actual frozen shader diagnostic and cleanup evidence across Worker cloning', () => {
  const error = new ShaderDiagnosticError({
    code: 'TEST_PIPELINE_FAILURE',
    message: 'Original native validation failure',
    category: 'pipeline',
    details: { binding: 2, reason: 'actual test diagnostic' },
  });
  const cleanup = { failures: [], afterBackendDestroy: { buffers: 0, textures: 0 } };
  const result = createFixtureFailure(error, { cases: [], cleanup });

  assert.equal(Object.isFrozen(error), true);
  assert.equal(Object.hasOwn(error, 'evidence'), false);
  assert.equal(result.error, error.stack);
  assert.equal(result.evidence.diagnostic, error.diagnostic);
  assert.deepEqual(structuredClone(result), result);
  assert.deepEqual(result.evidence.cleanup, cleanup);
});

test('keeps existing evidence on a non-extensible error without overwriting its ownership', () => {
  const error = new Error('fixture failed');
  const diagnostic = { message: 'original fixture context' };
  error.evidence = Object.freeze({ originalCase: 'thin-occluder', diagnostic });
  Object.preventExtensions(error);
  const result = createFixtureFailure(error, { cleanup: { failures: ['cleanup also failed'] } });

  assert.equal(result.evidence.originalCase, 'thin-occluder');
  assert.deepEqual(result.evidence.cleanup.failures, ['cleanup also failed']);
  assert.equal(result.evidence.diagnostic, diagnostic);
  assert.deepEqual(error.evidence, { originalCase: 'thin-occluder', diagnostic });
});

test('reports primitive initialization throws through the same failure envelope', () => {
  assert.equal(createFixtureFailure('initialization failed').error, 'initialization failed');
  assert.equal(createFixtureFailure(null).error, 'null');
  assert.deepEqual(structuredClone(createFixtureFailure(undefined)).evidence, { diagnostic: undefined });
});
