import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { findWgslReservedWords } from '../../tools/shaders/findWgslReservedWords.mjs';

test('rejects the repeated target failure and the earlier meta/pass mistakes at exact locations', () => {
  assert.deepEqual(findWgslReservedWords('fn scan(target: u32) {}\nvar meta: f32;\nlet pass = 1u;'), [
    { word: 'target', line: 1, column: 9 },
    { word: 'meta', line: 2, column: 5 },
    { word: 'pass', line: 3, column: 5 },
  ]);
});

test('ignores line comments and nested block comments without swallowing code after their end', () => {
  assert.deepEqual(findWgslReservedWords('// target\n/* meta /* pass */ // target */ let target = 1u;'), [
    { word: 'target', line: 2, column: 37 },
  ]);
});

test('accepts keyword syntax and complete ASCII or Unicode identifiers containing reserved substrings', () => {
  assert.deepEqual(
    findWgslReservedWords(
      'fn main() { var targetSurface: f32; let αtarget = 0xdeadbeefu; let passData = 1e-3f; _ = targetSurface; }'
    ),
    []
  );
});

test('preserves CRLF, lone CR and case-sensitive identifier diagnostics', () => {
  assert.deepEqual(findWgslReservedWords('// target\r\nlet NULL = 1;\rlet Self = 2;\nlet TARGET = 3;'), [
    { word: 'NULL', line: 2, column: 5 },
    { word: 'Self', line: 3, column: 5 },
  ]);
});

test('all WGSL line-break forms terminate line comments and advance locations', () => {
  for (const ending of ['\n', '\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029']) {
    assert.deepEqual(findWgslReservedWords('// target' + ending + 'let target = 1u;'), [
      { word: 'target', line: 2, column: 5 },
    ]);
  }
});

test('the real CLI fails for an unimported invalid shader and succeeds after its identifier is corrected', async () => {
  const buildRoot = resolve('.tmp/.build/wgslValidation');
  await mkdir(buildRoot, { recursive: true });
  const directory = await mkdtemp(resolve(buildRoot, 'cli-'));
  const shader = resolve(directory, 'selection.wgsl');
  const config = resolve(directory, 'scope.json');
  await writeFile(config, JSON.stringify({ roots: [directory] }));
  await writeFile(shader, 'fn scan(target: u32) {}');
  const failed = spawnSync(
    process.execPath,
    ['--max-old-space-size=1000', 'tools/shaders/checkWgsl.mjs', config],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 }
  );
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /selection\.wgsl:1:9: WGSL reserved word 'target'/);
  await writeFile(shader, 'fn scan(maskOffset: u32) {}');
  const passed = spawnSync(
    process.execPath,
    ['--max-old-space-size=1000', 'tools/shaders/checkWgsl.mjs', config],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 }
  );
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /passed: 1 files/);
});

test('the actual CLI checks maintained shader roots, including the repaired Nanite selector', () => {
  const result = spawnSync(process.execPath, ['--max-old-space-size=1000', 'tools/shaders/checkWgsl.mjs'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /passed: [1-9]\d* files/);
});
