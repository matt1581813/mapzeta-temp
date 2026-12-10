import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parse } from '@babel/parser';

const metadataKeys = new Set([
  'start',
  'end',
  'loc',
  'range',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'comments',
  'tokens',
  'errors',
]);

/** Parse actual TS syntax independently of the TS7 compiler's unavailable legacy compiler API. */
export function parseSource(path, source) {
  const plugins = [['typescript', { dts: /\.d\.(?:ts|mts|cts)$/.test(path) }]];
  if (path.endsWith('.tsx')) {
    plugins.push('jsx');
  }
  return parse(source, {
    sourceType: 'unambiguous',
    plugins,
    ranges: true,
    tokens: true,
    attachComment: true,
  });
}

/** Remove only source positions and printer metadata; type contracts, private names, node order and template raw/cooked remain. */
export function canonicalAst(value) {
  // Babel 7 retains a parenthesized type wrapper that Babel 8 omits; its child still records all union/index/operator structure.
  if (value?.type === 'TSParenthesizedType') {
    return canonicalAst(value.typeAnnotation);
  }
  if (typeof value === 'bigint') {
    return { bigintValue: value.toString() };
  }
  // Standalone empty statements in statement lists have no evaluation or binding effect; Prettier removes them.
  // A loop's direct EmptyStatement body is an object, so its control-flow shape remains in the comparison.
  if (Array.isArray(value)) {
    return value.filter((child) => child?.type !== 'EmptyStatement').map(canonicalAst);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (metadataKeys.has(key)) {
      continue;
    }
    // Optional quotes on noncomputed property names preserve the same string key and TypeScript property contract.
    // Computed, numeric, private and import/export names keep their original AST representation.
    if (key === 'key' && value.computed !== true && child?.type === 'StringLiteral') {
      result[key] = { type: 'PropertyName', value: child.value };
    } else if (key === 'key' && value.computed !== true && child?.type === 'Identifier') {
      result[key] = { type: 'PropertyName', value: child.name };
    } else {
      result[key] = canonicalAst(child);
    }
  }
  return result;
}

/** Count explicit no-op statement-list separators so printer removals remain visible in stage evidence. */
export function emptyStatementCount(value) {
  if (Array.isArray(value)) {
    return value.reduce(
      (count, child) => count + (child?.type === 'EmptyStatement' ? 1 : emptyStatementCount(child)),
      0
    );
  }
  if (value === null || typeof value !== 'object') {
    return 0;
  }
  return Object.entries(value).reduce(
    (count, [key, child]) => count + (metadataKeys.has(key) ? 0 : emptyStatementCount(child)),
    0
  );
}

/** Normalize comment indentation without discarding copyright/license/JSDoc words or @ts directive contents. */
export function commentContents(ast) {
  return ast.comments.map((comment) => ({
    type: comment.type,
    value: comment.value
      .replace(/\r\n?/g, '\n')
      .replace(/^\s*\* ?/gm, '')
      .replace(/\s+/g, ' ')
      .trim(),
  }));
}

/** Bind compiler directives to their next syntax token as well as the original directive text. */
export function compilerDirectives(ast) {
  return ast.comments
    .filter((comment) => /@ts-(?:ignore|expect-error|check|nocheck)\b/.test(comment.value))
    .map((comment) => {
      const next = ast.tokens.find((token) => token.start >= comment.end);
      return {
        directive: comment.value.trim(),
        nextToken: next?.type.label,
        nextValue: next?.value,
        lineGap: next === undefined ? null : next.loc.start.line - comment.loc.end.line,
      };
    });
}

/** Hash a reproducible semantic representation of types/runtime syntax and comment contracts. */
export function semanticIdentity(path, source) {
  const ast = parseSource(path, source);
  return {
    ast: createHash('sha256')
      .update(JSON.stringify(canonicalAst(ast.program)))
      .digest('hex'),
    comments: createHash('sha256')
      .update(JSON.stringify(commentContents(ast)))
      .digest('hex'),
    directives: compilerDirectives(ast),
  };
}

/** Prove a formatting operation preserved the complete type/runtime AST and required comment contracts. */
export function assertFormattingEquivalent(path, before, after) {
  assert.deepEqual(
    semanticIdentity(path, after),
    semanticIdentity(path, before),
    `Formatting changed syntax/type/template/comment semantics: ${path}`
  );
  return {
    beforeEmptyStatements: emptyStatementCount(parseSource(path, before).program),
    afterEmptyStatements: emptyStatementCount(parseSource(path, after).program),
  };
}
