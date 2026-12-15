import type {
  NormalizedFeatureTransformProgramOptions,
  NormalizedFeatureUniformLayout,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';

export interface FeatureTransformWgslDiagnostic {
  readonly section: 'helpers' | 'wgsl' | 'template';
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

export interface AssembledFeatureTransformShader {
  readonly code: string;
  readonly helpersStartLine: number;
  readonly helpersLineCount: number;
  readonly bodyStartLine: number;
  readonly bodyLineCount: number;
  readonly wrappedBody: boolean;
}

export interface CompiledFeatureTransformProgram {
  readonly id: string;
  readonly module: GPUShaderModule;
  readonly pipeline: GPUComputePipeline;
  readonly assembled: AssembledFeatureTransformShader;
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

const FORBIDDEN_KEYWORDS = new Set([
  'enable',
  'diagnostic',
  'requires',
  'override',
  'loop',
  'atomic',
]);

const FORBIDDEN_ADDRESS_SPACES = new Set([
  'storage',
  'uniform',
  'workgroup',
  'private',
  'handle',
]);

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
  section: 'helpers' | 'wgsl'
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
            message: 'Unbounded "while (true)" loop is forbidden in FeatureTransformProgram; use a bounded for-loop.',
          });
        }
      }
    }
  }
  return diags;
}

function _buildUserUniformStruct(layout: NormalizedFeatureUniformLayout): string {
  if (layout.fields.length === 0) {
    return 'struct UserUniforms {\n  _empty0: vec4f,\n}';
  }
  const lines = ['struct UserUniforms {'];
  let prevEnd = 0;
  let padIdx = 0;
  for (let i = 0; i < layout.fields.length; i++) {
    const f = layout.fields[i]!;
    while (prevEnd + 4 <= f.byteOffset) {
      // Explicit padding fields only if needed when byteOffset skips beyond natural WGSL alignment;
      // std140 rules for f32/i32/u32/vec2f/vec3f/vec4f/mat4x4f match WGSL uniform struct layout identically.
      prevEnd += 4;
      padIdx++;
    }
    void padIdx;
    lines.push(`  ${f.name}: ${f.type},`);
    prevEnd = f.byteOffset + f.byteSize;
  }
  // Ensure uniform struct covers at least 16 bytes so minBindingSize=16 always holds.
  if (prevEnd < 16) {
    for (let b = prevEnd; b < 16; b += 4) {
      lines.push(`  _pad_${b}: u32,`);
    }
  }
  lines.push('}');
  return lines.join('\n');
}

function _countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      count++;
    }
  }
  return count;
}

const TEMPLATE_HEADER = `// Auto-assembled MapZeta FeatureTransformProgram (S2 stateless ABI, WebGPU 1.0 Core).
struct _mz_FeatureTransformParams {
  // x: localCount, y: headerWordOffset, z: transformTableWordOffset,
  // w: flags (bit0: writeParity, bit1: prevValid, bit2: writeBothParities, bit3: enabled)
  info: vec4u,
  // x: timeSeconds, y: deltaTimeSeconds, z: layerHeightScale, w: reserved
  timing: vec4f,
  // x: modelId, y: hasManualTable (0/1), z: compCount, w: hasBounds (0/1)
  counts: vec4u,
  // xyz: fallbackOriginOffset, w: defaultMaterialClass (f32 bitcast u32)
  fallbackOrigin: vec4f,
}

struct FeatureContext {
  localId: u32,
  localCount: u32,
  modelId: u32,
  componentIndex: u32,
  featureId: vec2u,
  entityId: u32,
  parentEntityId: u32,
  pieceId: u32,
  fractureLevel: u32,
  localCenter: vec3f,
  localHalfExtents: vec3f,
  worldPos: vec3f,
  worldUp: vec3f,
  worldRadius: f32,
  layerScale: f32,
  seed: u32,
  time: f32,
  deltaTime: f32,
  materialClass: u32,
  hasBounds: u32,
}

struct FeatureOutput {
  translationWorld: vec3f,
  rotationAxisWorld: vec3f,
  rotationAngle: f32,
  scale: vec3f,
  translationLocal: vec3f,
  canSleep: u32,
  fractureRequest: u32,
  damage: f32,
}

fn defaultFeatureOutput() -> FeatureOutput {
  return FeatureOutput(
    vec3f(0.0),
    vec3f(0.0, 0.0, 1.0),
    0.0,
    vec3f(1.0),
    vec3f(0.0),
    0u,
    0u,
    0.0
  );
}

fn pcgHash(v: u32) -> u32 {
  var state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn hash01(seed: u32) -> f32 {
  return f32(pcgHash(seed) & 0xffffffu) / 16777215.0;
}

fn hashVec3Signed(seed: u32) -> vec3f {
  let h0 = hash01(seed);
  let h1 = hash01(seed ^ 0x9e3779b9u);
  let h2 = hash01(seed ^ 0x85ebca6bu);
  return vec3f(h0, h1, h2) * 2.0 - vec3f(1.0);
}

fn axisAngleMat3(axisIn: vec3f, angle: f32) -> mat3x3f {
  let len = length(axisIn);
  if (len < 1e-6 || abs(angle) < 1e-6) {
    return mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
  }
  let a = axisIn / len;
  let s = sin(angle);
  let c = cos(angle);
  let t = 1.0 - c;
  return mat3x3f(
    vec3f(t * a.x * a.x + c, t * a.x * a.y + s * a.z, t * a.x * a.z - s * a.y),
    vec3f(t * a.x * a.y - s * a.z, t * a.y * a.y + c, t * a.y * a.z + s * a.x),
    vec3f(t * a.x * a.z + s * a.y, t * a.y * a.z - s * a.x, t * a.z * a.z + c)
  );
}

fn eulerXyzMat3(rot: vec3f) -> mat3x3f {
  let cx = cos(rot.x);
  let sx = sin(rot.x);
  let cy = cos(rot.y);
  let sy = sin(rot.y);
  let cz = cos(rot.z);
  let sz = sin(rot.z);
  let rx = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, cx, sx), vec3f(0.0, -sx, cx));
  let ry = mat3x3f(vec3f(cy, 0.0, -sy), vec3f(0.0, 1.0, 0.0), vec3f(sy, 0.0, cy));
  let rz = mat3x3f(vec3f(cz, sz, 0.0), vec3f(-sz, cz, 0.0), vec3f(0.0, 0.0, 1.0));
  return rz * ry * rx;
}

struct _mz_Affine3x4 {
  r0: vec4f,
  r1: vec4f,
  r2: vec4f,
}

fn _mz_orderedU32ToFloat(u: u32) -> f32 {
  let raw = select(~u, u & 0x7fffffffu, (u & 0x80000000u) != 0u);
  return bitcast<f32>(raw);
}

fn _mz_identityAffine() -> _mz_Affine3x4 {
  return _mz_Affine3x4(
    vec4f(1.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 1.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 1.0, 0.0)
  );
}

fn _mz_buildPivotAffine(rotMat: mat3x3f, scaleVec: vec3f, translation: vec3f, pivot: vec3f) -> _mz_Affine3x4 {
  let c0 = rotMat[0] * scaleVec.x;
  let c1 = rotMat[1] * scaleVec.y;
  let c2 = rotMat[2] * scaleVec.z;
  let r0 = vec3f(c0.x, c1.x, c2.x);
  let r1 = vec3f(c0.y, c1.y, c2.y);
  let r2 = vec3f(c0.z, c1.z, c2.z);
  let t = translation + pivot - vec3f(dot(r0, pivot), dot(r1, pivot), dot(r2, pivot));
  return _mz_Affine3x4(vec4f(r0, t.x), vec4f(r1, t.y), vec4f(r2, t.z));
}

fn _mz_mulAffine(a: _mz_Affine3x4, b: _mz_Affine3x4) -> _mz_Affine3x4 {
  let bc0 = vec3f(b.r0.x, b.r1.x, b.r2.x);
  let bc1 = vec3f(b.r0.y, b.r1.y, b.r2.y);
  let bc2 = vec3f(b.r0.z, b.r1.z, b.r2.z);
  let bt = vec3f(b.r0.w, b.r1.w, b.r2.w);
  let a0 = a.r0.xyz;
  let a1 = a.r1.xyz;
  let a2 = a.r2.xyz;
  return _mz_Affine3x4(
    vec4f(dot(a0, bc0), dot(a0, bc1), dot(a0, bc2), dot(a0, bt) + a.r0.w),
    vec4f(dot(a1, bc0), dot(a1, bc1), dot(a1, bc2), dot(a1, bt) + a.r1.w),
    vec4f(dot(a2, bc0), dot(a2, bc1), dot(a2, bc2), dot(a2, bt) + a.r2.w)
  );
}`;

const TEMPLATE_FOOTER = `
@group(0) @binding(0) var<uniform> _mz_tp: _mz_FeatureTransformParams;
@group(0) @binding(1) var<storage, read> _mz_bounds: array<u32>;
@group(0) @binding(2) var<storage, read> _mz_compFrames: array<vec4f>;
@group(0) @binding(3) var<storage, read> _mz_manual: array<u32>;
@group(0) @binding(4) var<storage, read_write> _mz_arena: array<u32>;
@group(0) @binding(5) var<uniform> _mz_userUniforms: UserUniforms;

fn _mz_writeAffineSlot(wordOffset: u32, m: _mz_Affine3x4) {
  _mz_arena[wordOffset] = bitcast<u32>(m.r0.x);
  _mz_arena[wordOffset + 1u] = bitcast<u32>(m.r0.y);
  _mz_arena[wordOffset + 2u] = bitcast<u32>(m.r0.z);
  _mz_arena[wordOffset + 3u] = bitcast<u32>(m.r0.w);
  _mz_arena[wordOffset + 4u] = bitcast<u32>(m.r1.x);
  _mz_arena[wordOffset + 5u] = bitcast<u32>(m.r1.y);
  _mz_arena[wordOffset + 6u] = bitcast<u32>(m.r1.z);
  _mz_arena[wordOffset + 7u] = bitcast<u32>(m.r1.w);
  _mz_arena[wordOffset + 8u] = bitcast<u32>(m.r2.x);
  _mz_arena[wordOffset + 9u] = bitcast<u32>(m.r2.y);
  _mz_arena[wordOffset + 10u] = bitcast<u32>(m.r2.z);
  _mz_arena[wordOffset + 11u] = bitcast<u32>(m.r2.w);
}

@compute @workgroup_size(64)
fn computeCustomFeatureTransforms(@builtin(global_invocation_id) gid: vec3u) {
  let localId = gid.x;
  let localCount = _mz_tp.info.x;
  if (localId >= localCount) {
    return;
  }
  let flags = _mz_tp.info.w;
  let writeParity = flags & 1u;
  let prevValid = (flags >> 1u) & 1u;
  let writeBoth = (flags & 4u) != 0u;
  let programEnabled = (flags & 8u) != 0u;

  if (localId == 0u) {
    _mz_arena[_mz_tp.info.z] = writeParity | (prevValid << 1u) | select(0u, 4u, writeBoth);
    _mz_arena[_mz_tp.info.z + 1u] = localCount;
  }

  var pivotLocal = vec3f(0.0);
  var halfLocal = vec3f(0.0);
  var anchorMinusOrigin = _mz_tp.fallbackOrigin.xyz;
  var upWorld = vec3f(0.0, 0.0, 1.0);
  var mMat = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
  var invM = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
  var repComp = 0u;
  var hasBoundsFlag = 0u;
  if (_mz_tp.counts.w != 0u) {
    let bBase = localId * 8u;
    if (_mz_bounds[bBase + 7u] != 0u) {
      let bMin = vec3f(
        _mz_orderedU32ToFloat(_mz_bounds[bBase]),
        _mz_orderedU32ToFloat(_mz_bounds[bBase + 1u]),
        _mz_orderedU32ToFloat(_mz_bounds[bBase + 2u])
      );
      let bMax = vec3f(
        _mz_orderedU32ToFloat(_mz_bounds[bBase + 3u]),
        _mz_orderedU32ToFloat(_mz_bounds[bBase + 4u]),
        _mz_orderedU32ToFloat(_mz_bounds[bBase + 5u])
      );
      pivotLocal = 0.5 * (bMin + bMax);
      halfLocal = max(0.5 * (bMax - bMin), vec3f(0.0));
      let candidateComp = _mz_bounds[bBase + 6u];
      if (candidateComp < _mz_tp.counts.z) {
        repComp = candidateComp;
      }
      hasBoundsFlag = 1u;
    }
  }
  if (_mz_tp.counts.z > 0u) {
    let fBase = repComp * 8u;
    anchorMinusOrigin = _mz_compFrames[fBase].xyz;
    upWorld = _mz_compFrames[fBase + 1u].xyz;
    mMat = mat3x3f(_mz_compFrames[fBase + 2u].xyz, _mz_compFrames[fBase + 3u].xyz, _mz_compFrames[fBase + 4u].xyz);
    let ir0 = _mz_compFrames[fBase + 5u].xyz;
    let ir1 = _mz_compFrames[fBase + 6u].xyz;
    let ir2 = _mz_compFrames[fBase + 7u].xyz;
    invM = mat3x3f(
      vec3f(ir0.x, ir1.x, ir2.x),
      vec3f(ir0.y, ir1.y, ir2.y),
      vec3f(ir0.z, ir1.z, ir2.z)
    );
  }

  var mFinal = _mz_identityAffine();
  if (programEnabled) {
    let worldPos = anchorMinusOrigin + mMat * pivotLocal;
    let worldExt = abs(mMat[0]) * halfLocal.x + abs(mMat[1]) * halfLocal.y + abs(mMat[2]) * halfLocal.z;
    let ctx = FeatureContext(
      localId,
      localCount,
      _mz_tp.counts.x,
      repComp,
      vec2u(localId, 0u),
      localId,
      0xffffffffu,
      0u,
      0u,
      pivotLocal,
      halfLocal,
      worldPos,
      upWorld,
      length(worldExt),
      max(_mz_tp.timing.z, 1.0),
      (localId + 1u) ^ (_mz_tp.counts.x * 2654435761u),
      _mz_tp.timing.x,
      _mz_tp.timing.y,
      bitcast<u32>(_mz_tp.fallbackOrigin.w),
      hasBoundsFlag
    );
    let featOut = computeFeature(ctx, _mz_userUniforms);
    let rotWorld = axisAngleMat3(featOut.rotationAxisWorld, featOut.rotationAngle);
    let sVec = max(featOut.scale, vec3f(1e-4));
    let dispLocal = invM * featOut.translationWorld + featOut.translationLocal;
    let linearWorldConj = invM * rotWorld * mMat;
    let c0 = linearWorldConj[0] * sVec.x;
    let c1 = linearWorldConj[1] * sVec.y;
    let c2 = linearWorldConj[2] * sVec.z;
    let r0 = vec3f(c0.x, c1.x, c2.x);
    let r1 = vec3f(c0.y, c1.y, c2.y);
    let r2 = vec3f(c0.z, c1.z, c2.z);
    let tLocal = dispLocal + pivotLocal - vec3f(dot(r0, pivotLocal), dot(r1, pivotLocal), dot(r2, pivotLocal));
    mFinal = _mz_Affine3x4(vec4f(r0, tLocal.x), vec4f(r1, tLocal.y), vec4f(r2, tLocal.z));
  }

  // Optional per-feature manual override composed on top of the custom program output.
  if (_mz_tp.counts.y != 0u) {
    let recOff = _mz_manual[localId];
    if (recOff != 0u) {
      let kind = _mz_manual[recOff];
      var mManual = _mz_identityAffine();
      if (kind == 0u) {
        mManual = _mz_Affine3x4(
          vec4f(
            bitcast<f32>(_mz_manual[recOff + 4u]),
            bitcast<f32>(_mz_manual[recOff + 5u]),
            bitcast<f32>(_mz_manual[recOff + 6u]),
            bitcast<f32>(_mz_manual[recOff + 7u])
          ),
          vec4f(
            bitcast<f32>(_mz_manual[recOff + 8u]),
            bitcast<f32>(_mz_manual[recOff + 9u]),
            bitcast<f32>(_mz_manual[recOff + 10u]),
            bitcast<f32>(_mz_manual[recOff + 11u])
          ),
          vec4f(
            bitcast<f32>(_mz_manual[recOff + 12u]),
            bitcast<f32>(_mz_manual[recOff + 13u]),
            bitcast<f32>(_mz_manual[recOff + 14u]),
            bitcast<f32>(_mz_manual[recOff + 15u])
          )
        );
      } else {
        let hasPivot = (_mz_manual[recOff + 1u] & 1u) != 0u;
        let trans = vec3f(
          bitcast<f32>(_mz_manual[recOff + 4u]),
          bitcast<f32>(_mz_manual[recOff + 5u]),
          bitcast<f32>(_mz_manual[recOff + 6u])
        );
        let rot = vec3f(
          bitcast<f32>(_mz_manual[recOff + 7u]),
          bitcast<f32>(_mz_manual[recOff + 8u]),
          bitcast<f32>(_mz_manual[recOff + 9u])
        );
        let scl = vec3f(
          bitcast<f32>(_mz_manual[recOff + 10u]),
          bitcast<f32>(_mz_manual[recOff + 11u]),
          bitcast<f32>(_mz_manual[recOff + 12u])
        );
        let manPivot = select(
          pivotLocal,
          vec3f(
            bitcast<f32>(_mz_manual[recOff + 13u]),
            bitcast<f32>(_mz_manual[recOff + 14u]),
            bitcast<f32>(_mz_manual[recOff + 15u])
          ),
          hasPivot
        );
        mManual = _mz_buildPivotAffine(eulerXyzMat3(rot), scl, trans, manPivot);
      }
      mFinal = _mz_mulAffine(mManual, mFinal);
    }
  }

  let baseWord = _mz_tp.info.z + 4u + localId * 24u;
  if (writeBoth) {
    _mz_writeAffineSlot(baseWord, mFinal);
    _mz_writeAffineSlot(baseWord + 12u, mFinal);
  } else {
    _mz_writeAffineSlot(baseWord + writeParity * 12u, mFinal);
  }
}
`;

/** Assemble full WGSL module from validated user helpers + computeFeature source and record exact line offsets. */
export function assembleFeatureTransformShader(
  options: NormalizedFeatureTransformProgramOptions
): AssembledFeatureTransformShader {
  const uniformStruct = _buildUserUniformStruct(options.uniformLayout);
  const prefixParts = [TEMPLATE_HEADER, uniformStruct];
  const prefix = prefixParts.join('\n\n') + '\n';
  let currentLine = _countLines(prefix); // 1-based line number of the trailing empty line after '\n'

  let helpersStartLine = currentLine;
  let helpersLineCount = 0;
  let helpersBlock = '';
  if (options.helpersWgsl.length > 0) {
    helpersStartLine = currentLine;
    helpersLineCount = _countLines(options.helpersWgsl);
    helpersBlock = options.helpersWgsl + '\n';
    currentLine += helpersLineCount;
  }

  const hasExplicitFn = /\bfn\s+computeFeature\b/.test(options.wgsl);
  let bodyStartLine: number;
  let bodyLineCount = _countLines(options.wgsl);
  let bodyBlock: string;
  if (hasExplicitFn) {
    bodyStartLine = currentLine;
    bodyBlock = options.wgsl + '\n';
  } else {
    const wrapperHeader = 'fn computeFeature(ctx: FeatureContext, u: UserUniforms) -> FeatureOutput {\n';
    bodyStartLine = currentLine + 1;
    bodyBlock = wrapperHeader + options.wgsl + '\n}\n';
  }

  const code = prefix + helpersBlock + bodyBlock + TEMPLATE_FOOTER;
  return {
    code,
    helpersStartLine,
    helpersLineCount,
    bodyStartLine,
    bodyLineCount,
    wrappedBody: !hasExplicitFn,
  };
}

/** Map a generated template 1-based line number back to the user's `helpersWgsl` or `wgsl` section. */
export function mapTemplateLineToUserDiagnostic(
  assembled: AssembledFeatureTransformShader,
  templateLine: number,
  column: number,
  message: string
): FeatureTransformWgslDiagnostic {
  if (
    assembled.helpersLineCount > 0 &&
    templateLine >= assembled.helpersStartLine &&
    templateLine < assembled.helpersStartLine + assembled.helpersLineCount
  ) {
    return {
      section: 'helpers',
      line: templateLine - assembled.helpersStartLine + 1,
      column,
      message,
    };
  }
  if (
    assembled.bodyLineCount > 0 &&
    templateLine >= assembled.bodyStartLine &&
    templateLine < assembled.bodyStartLine + assembled.bodyLineCount
  ) {
    return {
      section: 'wgsl',
      line: templateLine - assembled.bodyStartLine + 1,
      column,
      message,
    };
  }
  return {
    section: 'template',
    line: templateLine,
    column,
    message,
  };
}

/**
 * Validate, assemble, and natively compile a stateless FeatureTransformProgram compute pipeline.
 * Fails atomically with user-mapped line numbers before touching any active pipeline.
 */
export async function compileFeatureTransformProgram(
  backend: WebGPUBackend,
  customLayout: BindGroupLayoutRecord,
  options: NormalizedFeatureTransformProgramOptions
): Promise<CompiledFeatureTransformProgram> {
  const staticDiags = [
    ...validateUserFeatureWgsl(options.helpersWgsl, 'helpers'),
    ...validateUserFeatureWgsl(options.wgsl, 'wgsl'),
  ];
  if (staticDiags.length > 0) {
    throw new FeatureTransformCompilationError(options.id, staticDiags);
  }

  const assembled = assembleFeatureTransformShader(options);
  const device = backend.device;
  const hasErrorScope =
    typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';

  if (hasErrorScope) {
    device.pushErrorScope('validation');
  }
  const module = device.createShaderModule({
    label: `featureTransformProgram.${options.id}`,
    code: assembled.code,
  });
  const moduleScopeError = hasErrorScope ? await device.popErrorScope() : null;

  if (typeof module.getCompilationInfo === 'function') {
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length > 0) {
      const mapped = errors.map((e) =>
        mapTemplateLineToUserDiagnostic(
          assembled,
          Math.max(1, e.lineNum),
          Math.max(1, e.linePos),
          e.message
        )
      );
      throw new FeatureTransformCompilationError(options.id, mapped);
    }
  }
  if (moduleScopeError !== null) {
    throw new FeatureTransformCompilationError(options.id, [
      {
        section: 'wgsl',
        line: 1,
        column: 1,
        message: moduleScopeError.message,
      },
    ]);
  }

  const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
  const pipelineLayout = await backend.pipelineLayouts.getOrCreate([customLayout, empty, empty, empty]);
  const desc: GPUComputePipelineDescriptor = {
    label: `featureTransformProgram.${options.id}`,
    layout: pipelineLayout.layout,
    compute: {
      module,
      entryPoint: 'computeCustomFeatureTransforms',
    },
  };
  let pipeline: GPUComputePipeline;
  if (hasErrorScope) {
    device.pushErrorScope('validation');
  }
  try {
    if (typeof device.createComputePipelineAsync === 'function') {
      pipeline = await device.createComputePipelineAsync(desc);
    } else {
      pipeline = device.createComputePipeline(desc);
    }
  } catch (error) {
    if (hasErrorScope) {
      await device.popErrorScope().catch(() => null);
    }
    throw new FeatureTransformCompilationError(options.id, [
      {
        section: 'wgsl',
        line: 1,
        column: 1,
        message: error instanceof Error ? error.message : String(error),
      },
    ]);
  }
  const pipelineScopeError = hasErrorScope ? await device.popErrorScope() : null;
  if (pipelineScopeError !== null) {
    throw new FeatureTransformCompilationError(options.id, [
      {
        section: 'wgsl',
        line: 1,
        column: 1,
        message: pipelineScopeError.message,
      },
    ]);
  }

  return {
    id: options.id,
    module,
    pipeline,
    assembled,
  };
}
