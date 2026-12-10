import assert from 'node:assert/strict';
import test from 'node:test';
import { DeveloperError } from '@cesium/core';
import {
  createShaderDiagnostic,
  ShaderDiagnosticError,
} from '../../../src/render/gpu/shaders/ShaderDiagnostic.js';
import {
  createCompilationReport,
  mergeCompilationDiagnostics,
} from '../../../src/render/gpu/shaders/CompilationReport.js';
import { mapCompilationMessages } from '../../../src/render/gpu/shaders/mapCompilationMessages.js';
import type { ShaderDiagnostic } from '../../../src/render/gpu/shaders/ShaderDiagnostic.js';

/** Original diagnostic case 1 preserves every supported field and a detached deeply frozen CPU snapshot. */
test('preserves every declared Shader diagnostic field', () => {
  const input = {
    code: 'shader-module-error',
    message: 'Invalid entry point',
    category: 'module',
    severity: 'warning',
    path: 'recipe.sourceRoots.vertex',
    recipeId: 'depth-plane',
    variantKey: 'depth',
    semanticKey: 'semantic-key',
    moduleKey: 'module-key',
    pipelineKey: 'pipeline-key',
    stage: 'vertex',
    entryPoint: 'vsMain',
    sourceId: 'czm/depthPlane',
    sourceRevision: 'revision/1',
    sourceLine: 7,
    sourceColumn: 3,
    generatedLine: 15,
    generatedColumn: 2,
    generatedKind: 'entry-wrapper',
    includeStack: ['depth-plane', 'czm/depthPlane'],
    deviceGeneration: 'device/1',
    frameNumber: 0,
    details: { compiler: { offset: 0, length: 4 } },
  };
  const diagnostic = createShaderDiagnostic(input);
  assert.deepEqual(diagnostic, input);
  assert.deepEqual(structuredClone(diagnostic), input);
  assert.notEqual(diagnostic, input);
  assert.equal(Object.isFrozen(diagnostic), true);
  assert.equal(Object.isFrozen(diagnostic.includeStack), true);
  assert.equal(Object.isFrozen((diagnostic.details as { compiler: unknown }).compiler), true);
});
/** Original case 2 retains valid zero identities while omitting undefined positions. */
test('accepts zero diagnostic generation and frame while omitting unknown positions', () => {
  const diagnostic = createShaderDiagnostic({
    code: 'test',
    message: 'message',
    sourceRevision: 0,
    deviceGeneration: 0,
    frameNumber: 0,
    sourceLine: undefined,
    details: undefined,
  });
  assert.equal(diagnostic.deviceGeneration, 0);
  assert.equal(diagnostic.frameNumber, 0);
  assert.equal(Object.hasOwn(diagnostic, 'sourceLine'), false);
  assert.equal(Object.hasOwn(diagnostic, 'details'), false);
});
/** Original case 3 retains an independent snapshot in the same core DeveloperError base class. */
test('retains an independent immutable diagnostic in DeveloperError', () => {
  const input = {
    code: 'original',
    message: 'original message',
    details: { nested: [1] },
    includeStack: ['root'],
  };
  const error = new ShaderDiagnosticError(input);
  input.code = 'mutated';
  input.message = 'mutated message';
  input.details.nested[0] = 2;
  input.includeStack.push('extra');
  assert.equal(error instanceof DeveloperError, true);
  assert.equal(error instanceof Error, true);
  assert.equal(error.code, 'original');
  assert.equal(error.message, 'original message');
  assert.equal(error.diagnostic.code, error.code);
  assert.deepEqual((error.diagnostic.details as { nested: number[] }).nested, [1]);
  assert.deepEqual(error.diagnostic.includeStack, ['root']);
  assert.equal(Object.isFrozen(error), true);
  assert.equal(Object.isFrozen(error.diagnostic), true);
  assert.equal(Object.isFrozen((error.diagnostic.details as { nested: unknown }).nested), true);
});
/** Original case 4 treats raw diagnostic capture as the external data boundary. */
test('validates required diagnostic fields for factory and error construction', () => {
  for (const input of [
    undefined,
    null,
    [],
    new Date(),
    {},
    { code: '', message: 'm' },
    { code: 'c' },
    { code: 'c', message: 1 },
  ]) {
    assert.throws(() => createShaderDiagnostic(input), TypeError);
    assert.throws(() => new ShaderDiagnosticError(input), TypeError);
  }
});
/** Original case 5 preserves all enum, finite identity and one-based position constraints. */
test('rejects incorrect diagnostic types and unsupported enum values', () => {
  const fields = [
    { category: 'unknown' },
    { severity: 'fatal' },
    { stage: 'geometry' },
    { generatedKind: 'abi-declaration' },
    { generatedKind: 'unknown' },
    { recipeId: 1 },
    { variantKey: false },
    { semanticKey: {} },
    { moduleKey: [] },
    { pipelineKey: null },
    { entryPoint: 3 },
    { path: [] },
    { sourceId: false },
    { deviceGeneration: '' },
    { deviceGeneration: -1 },
    { deviceGeneration: 0.5 },
    { deviceGeneration: -0 },
    { frameNumber: -0 },
    { frameNumber: -1 },
    { sourceRevision: NaN },
    { sourceRevision: Infinity },
    { sourceRevision: -0 },
    { sourceLine: 0 },
    { sourceColumn: -1 },
    { generatedLine: 0 },
    { generatedColumn: 0.5 },
    { includeStack: null },
    { includeStack: [1] },
    { typoField: 'lost data' },
  ];
  for (const field of fields) {
    assert.throws(() => createShaderDiagnostic({ code: 'c', message: 'm', ...field }), TypeError);
  }
});
/** Original case 6 must report another compiler failure without executing caller-provided accessors. */
test('does not execute root or nested accessors during diagnostic capture', () => {
  let calls = 0;
  const inputs = [
    {
      get code() {
        calls++;
        return 'c';
      },
      message: 'm',
    },
    {
      code: 'c',
      message: 'm',
      get severity() {
        calls++;
        return 'error';
      },
    },
    {
      code: 'c',
      message: 'm',
      details: {
        get value() {
          calls++;
          return 1;
        },
      },
    },
  ];
  for (const input of inputs) {
    assert.throws(() => createShaderDiagnostic(input), TypeError);
    assert.throws(() => new ShaderDiagnosticError(input), TypeError);
  }
  assert.equal(calls, 0);
});
/** Original case 7 prevents native/arbitrary objects from entering a retained CPU-only diagnostic report. */
test('rejects hidden, symbolic, cyclic, sparse and non-data details', () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const hidden = {};
  Object.defineProperty(hidden, 'value', { value: 1 });
  for (const details of [
    cyclic,
    hidden,
    new Array(1),
    { value: undefined },
    { value: 1n },
    { value: Symbol('x') },
    { value() {} },
    new Date(),
    { [Symbol('x')]: 1 },
  ]) {
    assert.throws(() => createShaderDiagnostic({ code: 'c', message: 'm', details }), TypeError);
  }
  const input = { code: 'c', message: 'm' };
  Object.defineProperty(input, 'severity', { value: 'error' });
  assert.throws(() => createShaderDiagnostic(input), TypeError);
  assert.throws(() => createShaderDiagnostic({ code: 'c', message: 'm', [Symbol('x')]: 1 }), TypeError);
});
/** Original case 8 must retain prototype-looking metadata keys as ordinary own data. */
test('accepts null-prototype diagnostics and copies prototype-looking keys safely', () => {
  const input = Object.assign(Object.create(null) as Record<string, unknown>, { code: 'c', message: 'm' });
  input.details = JSON.parse('{"__proto__":{"polluted":true},"constructor":"data"}') as unknown;
  const diagnostic = createShaderDiagnostic(input);
  const details = diagnostic.details as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(details), Object.prototype);
  assert.equal(Object.hasOwn(details, '__proto__'), true);
  assert.equal(details.constructor, 'data');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
/** Original mapper case 1 preserves generated columns while refusing to invent original columns from a line-only map. */
test('maps source lines and generated kinds without fabricating source columns', () => {
  const diagnostics = mapCompilationMessages({
    stage: 'vertex',
    moduleKey: 'module-key',
    deviceGeneration: 1,
    sourceMap: {
      lineCount: 2,
      sourceMap: [
        { sourceId: 'root', sourceRevision: 1, sourceLine: 7, includeStack: ['root'] },
        { generatedKind: 'entry-wrapper' },
      ],
    },
    messages: [
      { type: 'warning', message: 'source', lineNum: 1, linePos: 3 },
      { type: 'info', message: 'generated', lineNum: 2, linePos: 1 },
      { type: 'error', message: 'unknown', lineNum: 99, linePos: 2 },
    ],
  });
  assert.equal(diagnostics[0]!.sourceId, 'root');
  assert.equal(diagnostics[0]!.sourceLine, 7);
  assert.equal(diagnostics[0]!.sourceColumn, undefined);
  assert.equal(diagnostics[1]!.generatedKind, 'entry-wrapper');
  assert.equal(diagnostics[2]!.generatedLine, 99);
  assert.equal(diagnostics[2]!.sourceId, undefined);
});
/** Original mapper case 2 never turns malformed metadata into an authoritative source location. */
test('does not copy malformed map lines into source positions', () => {
  const diagnostics = mapCompilationMessages({
    stage: 'fragment',
    moduleKey: 'malformed-map-key',
    deviceGeneration: 2,
    sourceMap: { lineCount: 1, sourceMap: [{ sourceId: 'untrusted-only' }] },
    messages: [{ type: 'error', message: 'bad map', lineNum: 1, linePos: 1 }],
  });
  assert.equal(diagnostics[0]!.generatedLine, 1);
  assert.equal(diagnostics[0]!.sourceId, undefined);
  assert.equal(diagnostics[0]!.sourceLine, undefined);
  assert.equal((diagnostics[0]!.details as { sourceMapStatus: string }).sourceMapStatus, 'invalid-line');
});
/** Original mapper case 3 detects an inconsistent map-length contract instead of fabricating a generated-kind match. */
test('rejects a malformed stage-map length without inventing locations', () => {
  const diagnostics = mapCompilationMessages({
    stage: 'fragment',
    moduleKey: 'length-map-key',
    deviceGeneration: 2,
    sourceMap: { lineCount: 2, sourceMap: [{ generatedKind: 'entry-wrapper' }] },
    messages: [{ type: 'error', message: 'bad length', lineNum: 1, linePos: 1 }],
  });
  assert.equal(diagnostics[0]!.generatedKind, undefined);
  assert.equal((diagnostics[0]!.details as { sourceMapStatus: string }).sourceMapStatus, 'invalid-map');
});
/** Original report case 1 merges already admitted immutable diagnostic arrays in deterministic order. */
test('merges frozen diagnostic groups without mutating them', () => {
  const cpu = Object.freeze([createShaderDiagnostic({ code: 'cpu', message: 'cpu' })]);
  const gpu = Object.freeze([createShaderDiagnostic({ code: 'gpu', message: 'gpu' })]);
  const merged = mergeCompilationDiagnostics(cpu, gpu);
  assert.deepEqual(merged, [cpu[0], gpu[0]]);
  assert.equal(Object.isFrozen(merged), true);
  assert.throws(
    () => mergeCompilationDiagnostics('not-an-array' as unknown as ShaderDiagnostic[]),
    /must be an array/
  );
});
/** Original report case 2 counts actual admitted severities and freezes the report. */
test('counts compilation diagnostics and freezes the report', () => {
  const warning = createShaderDiagnostic({ code: 'warning', message: 'warning', severity: 'warning' });
  const info = createShaderDiagnostic({ code: 'info', message: 'info', severity: 'info' });
  const report = createCompilationReport({
    status: 'ready',
    moduleKey: 'module-key',
    stage: 'compute',
    deviceGeneration: 1,
    diagnostics: [warning, info],
  });
  assert.equal(Object.isFrozen(report), true);
  assert.equal(report.messageCount, 2);
  assert.equal(report.warningCount, 1);
  assert.equal(report.infoCount, 1);
  assert.equal(report.errorCount, 0);
});
