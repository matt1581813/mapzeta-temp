import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as prettier from 'prettier';
import { collectScope, projectRoot } from './runTypescriptStyle.mjs';
import { parseSource, canonicalAst, commentContents, compilerDirectives } from './sourceAnalysis.mjs';

const metadataKeys = new Set([
  'loc',
  'start',
  'end',
  'range',
  'tokens',
  'comments',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'extra',
]);

/** Visit real syntax nodes only; comment/template text never becomes executable input to these edits. */
function _visit(value, callback, parent, key) {
  if (Array.isArray(value)) {
    for (const child of value) {
      _visit(child, callback, parent, key);
    }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (typeof value.type === 'string') {
    callback(value, parent, key);
  }
  for (const [name, child] of Object.entries(value)) {
    if (!metadataKeys.has(name)) {
      _visit(child, callback, value, name);
    }
  }
}

/** Identify only branch/loop bodies; else-if chains, labelled targets and loop headers remain structurally intact. */
function _bodyKeys(node) {
  if (node.type === 'IfStatement') {
    return node.alternate?.type === 'IfStatement' ? ['consequent'] : ['consequent', 'alternate'];
  }
  if (
    ['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'].includes(
      node.type
    )
  ) {
    return ['body'];
  }
  return [];
}

/** Apply nonoverlapping token edits from right to left, retaining every untouched byte between them. */
function _applyEdits(source, edits) {
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let result = source;
  for (const edit of edits) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

/** Add blocks around existing statements only; do not introduce bindings, rename labels or alter else attachment. */
function _addBlocks(path, source, changes) {
  const ast = parseSource(path, source);
  const edits = [];
  _visit(ast.program, (node) => {
    for (const key of _bodyKeys(node)) {
      const body = node[key];
      if (body === null || body === undefined || body.type === 'BlockStatement') {
        continue;
      }
      assert.ok(
        body.type !== 'FunctionDeclaration' &&
          body.type !== 'ClassDeclaration' &&
          !(body.type === 'VariableDeclaration' && body.kind !== 'var'),
        `Scope-sensitive unbraced declaration: ${path}:${body.loc.start.line}`
      );
      edits.push(
        { start: body.start, end: body.start, text: '{\n' },
        { start: body.end, end: body.end, text: '\n}' }
      );
      changes.blocks.push({ line: body.loc.start.line, owner: node.type, key, originalBody: body.type });
    }
  });
  return _applyEdits(source, edits);
}

/** Split ordinary declarations in place, repeating export/declare where required and leaving all for headers untouched. */
function _splitDeclarations(path, source, changes) {
  const ast = parseSource(path, source);
  const edits = [];
  _visit(ast.program, (node, parent, key) => {
    if (node.type !== 'VariableDeclaration' || node.declarations.length < 2) {
      return;
    }
    if (
      (parent?.type === 'ForStatement' && key === 'init') ||
      (['ForInStatement', 'ForOfStatement'].includes(parent?.type) && key === 'left')
    ) {
      changes.preservedLoopDeclarations.push({
        line: node.loc.start.line,
        kind: node.kind,
        count: node.declarations.length,
      });
      return;
    }
    const exported = parent?.type === 'ExportNamedDeclaration';
    const prefix = `${exported ? 'export ' : ''}${node.declare ? 'declare ' : ''}${node.kind} `;
    for (let index = 0; index < node.declarations.length - 1; index++) {
      const left = node.declarations[index];
      const right = node.declarations[index + 1];
      const comma = ast.tokens.find(
        (token) => token.start >= left.end && token.end <= right.start && token.type.label === ','
      );
      assert.ok(comma, `Missing declaration separator: ${path}:${left.loc.start.line}`);
      edits.push({ start: comma.start, end: comma.end, text: `; ${prefix}` });
    }
    changes.declarations.push({
      line: node.loc.start.line,
      kind: node.kind,
      count: node.declarations.length,
      exported,
      declared: node.declare === true,
    });
  });
  return _applyEdits(source, edits);
}

/** Expand existing JSDoc block tags without inventing prose or inspecting pseudo-comments inside strings/templates. */
function _expandDocs(path, source, changes) {
  const ast = parseSource(path, source);
  const edits = [];
  const tags =
    /[ \t]+(?=@(?:param|returns?|throws?|private|internal|public|protected|type|typedef|property|template|deprecated|see|example|remarks|override|readonly|constructor|class|async)\b)/g;
  for (const comment of ast.comments) {
    const original = source.slice(comment.start, comment.end);
    if (comment.type !== 'CommentBlock' || !original.startsWith('/**')) {
      continue;
    }
    let changed = false;
    const rewritten = original.replace(tags, (spaces, offset) => {
      const prefix = original.slice(original.lastIndexOf('\n', offset) + 1, offset);
      if (/^\s*\*?\s*$/.test(prefix)) {
        return spaces;
      }
      changed = true;
      return '\n * ';
    });
    if (changed) {
      const text = rewritten.replace(/\s*\*\/$/, '\n */');
      edits.push({ start: comment.start, end: comment.end, text });
      changes.jsdoc.push({ line: comment.loc.start.line });
    }
  }
  return _applyEdits(source, edits);
}

/** Expand only statement-list declarations for comparison; declarations within loop-header fields remain exact. */
function _statementList(list) {
  const result = [];
  for (const node of list) {
    if (node?.type === 'EmptyStatement') {
      continue;
    }
    if (node?.type === 'VariableDeclaration' && node.declarations.length > 1) {
      for (const declaration of node.declarations) {
        result.push({ ...node, declarations: [declaration] });
      }
    } else if (
      node?.type === 'ExportNamedDeclaration' &&
      node.declaration?.type === 'VariableDeclaration' &&
      node.declaration.declarations.length > 1
    ) {
      for (const declaration of node.declaration.declarations) {
        result.push({ ...node, declaration: { ...node.declaration, declarations: [declaration] } });
      }
    } else {
      result.push(node);
    }
  }
  return result;
}

/** Compare full type/runtime syntax, accepting only each specifically added transparent control block and same-order declaration expansion. */
function _compare(before, after, path) {
  if (Array.isArray(before) || Array.isArray(after)) {
    assert.ok(Array.isArray(before) && Array.isArray(after), path);
    const left = _statementList(before);
    const right = _statementList(after);
    assert.equal(right.length, left.length, path);
    for (let index = 0; index < left.length; index++) {
      _compare(left[index], right[index], `${path}[${index}]`);
    }
    return;
  }
  if (before === null || after === null || typeof before !== 'object' || typeof after !== 'object') {
    assert.deepEqual(after, before, path);
    return;
  }
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), path);
  for (const key of Object.keys(before)) {
    const oldBody = before[key];
    const newBody = after[key];
    if (
      _bodyKeys(before).includes(key) &&
      oldBody?.type !== 'BlockStatement' &&
      newBody?.type === 'BlockStatement'
    ) {
      assert.ok(oldBody !== null && oldBody !== undefined && newBody.directives.length === 0, path);
      assert.ok(
        oldBody.type !== 'FunctionDeclaration' &&
          oldBody.type !== 'ClassDeclaration' &&
          !(oldBody.type === 'VariableDeclaration' && oldBody.kind !== 'var'),
        path
      );
      _compare([oldBody], newBody.body, `${path}.${key}:added-transparent-block`);
    } else {
      _compare(oldBody, newBody, `${path}.${key}`);
    }
  }
}

/** Prove structural edits retained contracts, order, private runtime fields, literal values, templates and original comment words. */
export function assertStructureEquivalent(path, before, after) {
  const left = parseSource(path, before);
  const right = parseSource(path, after);
  _compare(canonicalAst(left.program), canonicalAst(right.program), path);
  assert.deepEqual(commentContents(right), commentContents(left), `Comment content changed: ${path}`);
  assert.deepEqual(
    compilerDirectives(right),
    compilerDirectives(left),
    `Compiler directive changed: ${path}`
  );
}

/** Make the three explicit readability edits and prove their complete type/runtime/comment equivalence before returning text. */
export async function structureSource(path, source, options) {
  const changes = { blocks: [], declarations: [], preservedLoopDeclarations: [], jsdoc: [] };
  let result = _addBlocks(path, source, changes);
  result = _splitDeclarations(path, result, changes);
  result = _expandDocs(path, result, changes);
  result = await prettier.format(result, { ...options, filepath: path });
  assertStructureEquivalent(path, source, result);
  return { source: result, changes };
}

/** Apply a bounded sequential structural batch to the same explicit managed scope, checking each original identity immediately before write. */
export async function main(configPath, reportPath) {
  const config = JSON.parse(await readFile(resolve(projectRoot, configPath), 'utf8'));
  const options = JSON.parse(await readFile(resolve(projectRoot, '.prettierrc.json'), 'utf8'));
  const scope = await collectScope(config);
  const results = [];
  const failures = [];
  for (const path of scope.files) {
    const absolute = resolve(projectRoot, path);
    const source = await readFile(absolute, 'utf8');
    try {
      const result = await structureSource(path, source, options);
      assert.equal(await readFile(absolute, 'utf8'), source, `Concurrent source change: ${path}`);
      if (result.source !== source) {
        await writeFile(absolute, result.source);
      }
      results.push({
        path,
        changed: result.source !== source,
        changes: result.changes,
        sha256: createHash('sha256').update(result.source).digest('hex'),
      });
    } catch (error) {
      failures.push({ path, message: error.message });
    }
  }
  const report = {
    includedCount: scope.files.length,
    results,
    failures,
    changedCount: results.filter((entry) => entry.changed).length,
  };
  const output = resolve(projectRoot, reportPath);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(
    `Structure: ${report.includedCount} files, ${report.changedCount} changed, ${failures.length} retained for review.\n`
  );
  assert.equal(failures.length, 0, 'Structural equivalence failures require review.');
  return report;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.equal(
      process.argv.length,
      4,
      'Usage: node tools/typescriptStyle/structureTypescript.mjs scopeConfig report'
    );
    await main(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
