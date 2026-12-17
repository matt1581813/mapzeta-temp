export interface FeatureTransformWgslDiagnostic {
  readonly section: 'helpers' | 'init' | 'wgsl' | 'template';
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export class FeatureTransformCompilationError extends Error {
  readonly diagnostics: readonly FeatureTransformWgslDiagnostic[];

  constructor(programId: string, diagnostics: readonly FeatureTransformWgslDiagnostic[]) {
    const details = diagnostics
      .map((d) =>
        d.section === 'template'
          ? `[template:${d.line}:${d.column}] ${d.message}`
          : `[${d.section}:${d.line}:${d.column}] ${d.message}`
      )
      .join('\n');
    super(`FeatureTransformProgram "${programId}" WGSL compilation failed:\n${details}`);
    this.name = 'FeatureTransformCompilationError';
    this.diagnostics = Object.freeze(diagnostics.slice());
  }
}

interface ScannedToken {
  readonly kind: 'ident' | 'attr' | 'symbol';
  readonly text: string;
  readonly line: number;
  readonly column: number;
}

const FORBIDDEN_ATTRIBUTES = new Set([
  '@group',
  '@binding',
  '@compute',
  '@vertex',
  '@fragment',
  '@workgroup_size',
  '@builtin',
  '@location',
  '@interpolate',
  '@invariant',
]);

const FORBIDDEN_KEYWORDS = new Set(['enable', 'diagnostic', 'requires', 'override', 'loop', 'atomic']);

const FORBIDDEN_ADDRESS_SPACES = new Set(['storage', 'uniform', 'workgroup', 'private', 'handle']);

/** Tokenize WGSL while stripping comments (including nested block comments) and tracking exact 1-based line/column. */
function _scanWgslTokens(source: string): ScannedToken[] {
  const tokens: ScannedToken[] = [];
  let line = 1;
  let col = 1;
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source.charCodeAt(i);
    if (ch === 10) {
      line++;
      col = 1;
      i++;
      continue;
    }
    if (ch === 13 || ch === 32 || ch === 9) {
      col++;
      i++;
      continue;
    }
    // Line comment
    if (ch === 47 && i + 1 < n && source.charCodeAt(i + 1) === 47) {
      i += 2;
      col += 2;
      while (i < n && source.charCodeAt(i) !== 10) {
        i++;
        col++;
      }
      continue;
    }
    // Nested WGSL block comment /* ... */
    if (ch === 47 && i + 1 < n && source.charCodeAt(i + 1) === 42) {
      let depth = 1;
      i += 2;
      col += 2;
      while (i < n && depth > 0) {
        const c0 = source.charCodeAt(i);
        const c1 = i + 1 < n ? source.charCodeAt(i + 1) : 0;
        if (c0 === 10) {
          line++;
          col = 1;
          i++;
        } else if (c0 === 47 && c1 === 42) {
          depth++;
          i += 2;
          col += 2;
        } else if (c0 === 42 && c1 === 47) {
          depth--;
          i += 2;
          col += 2;
        } else {
          i++;
          col++;
        }
      }
      continue;
    }
    // Attribute @name
    if (ch === 64) {
      const startCol = col;
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(source[j]!)) {
        j++;
      }
      tokens.push({ kind: 'attr', text: source.slice(i, j), line, column: startCol });
      col += j - i;
      i = j;
      continue;
    }
    // Identifier / keyword
    if (/[A-Za-z_]/.test(source[i]!)) {
      const startCol = col;
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(source[j]!)) {
        j++;
      }
      tokens.push({ kind: 'ident', text: source.slice(i, j), line, column: startCol });
      col += j - i;
      i = j;
      continue;
    }
    tokens.push({ kind: 'symbol', text: source[i]!, line, column: col });
    i++;
    col++;
  }
  return tokens;
}

/**
 * Validate user WGSL against the MapZeta restricted safe subset before module compilation:
 * blocks resource bindings, entry-point attributes, engine internal `_mz_` symbols,
 * module-scope mutable address spaces, and unbounded loops (`loop` / `while (true)`).
 */
export function validateUserFeatureWgsl(
  source: string,
  section: 'helpers' | 'init' | 'wgsl'
): FeatureTransformWgslDiagnostic[] {
  const diags: FeatureTransformWgslDiagnostic[] = [];
  if (source.trim().length === 0) {
    return diags;
  }
  const tokens = _scanWgslTokens(source);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'attr' && FORBIDDEN_ATTRIBUTES.has(tok.text)) {
      diags.push({
        section,
        line: tok.line,
        column: tok.column,
        message: `Forbidden WGSL attribute "${tok.text}" in FeatureTransformProgram.`,
      });
      continue;
    }
    if (tok.kind === 'ident') {
      if (tok.text.startsWith('_mz_')) {
        diags.push({
          section,
          line: tok.line,
          column: tok.column,
          message: `Identifier "${tok.text}" uses reserved engine prefix "_mz_".`,
        });
        continue;
      }
      if (FORBIDDEN_KEYWORDS.has(tok.text)) {
        diags.push({
          section,
          line: tok.line,
          column: tok.column,
          message: `Forbidden WGSL construct "${tok.text}" in FeatureTransformProgram.`,
        });
        continue;
      }
      // Block `var<storage|uniform|workgroup|private|handle>` declarations
      if (tok.text === 'var' && tokens[i + 1]?.text === '<') {
        const space = tokens[i + 2];
        if (space !== undefined && FORBIDDEN_ADDRESS_SPACES.has(space.text)) {
          diags.push({
            section,
            line: tok.line,
            column: tok.column,
            message: `Forbidden address space "var<${space.text}>" in FeatureTransformProgram (only function-local var is allowed).`,
          });
        }
      }
      // Block infinite `while (true)` or `while true`
      if (tok.text === 'while') {
        const next1 = tokens[i + 1];
        const next2 = tokens[i + 2];
        if (
          next1?.text === 'true' ||
          (next1?.text === '(' && next2?.text === 'true' && tokens[i + 3]?.text === ')')
        ) {
          diags.push({
            section,
            line: tok.line,
            column: tok.column,
            message:
              'Unbounded "while (true)" loop is forbidden in FeatureTransformProgram; use a bounded for-loop.',
          });
        }
      }
    }
  }
  return diags;
}
