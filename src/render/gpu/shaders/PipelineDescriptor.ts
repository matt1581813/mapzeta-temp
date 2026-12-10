import { captureShaderFields } from './ShaderSource.js';
import { captureShaderData } from './ShaderDiagnostic.js';
import { isPipelineLayoutRecord } from './PipelineLayoutCache.js';
import type { PipelineLayoutRecord } from './PipelineLayoutCache.js';
import type { ShaderModuleCache } from './ShaderModuleCache.js';
import type { ShaderModuleHandle } from './ShaderModuleHandle.js';
import type { ShaderStage } from './ShaderDiagnostic.js';
import type { ShaderLayoutOwner } from './PreparedLayoutCache.js';

/** The existing device owner supplies module admission and prepared layouts. */
export interface PipelineDescriptorOwner extends ShaderLayoutOwner {
  readonly shaderModules: ShaderModuleCache;
}
/** Preparation holds native descriptors only while compiling; serialized identity contains CPU data and derived keys. */
export interface CapturedPipeline<Descriptor> {
  readonly descriptor: Descriptor;
  readonly serializedIdentity: string;
  readonly modules: readonly ShaderModuleHandle[];
}
const computeFields = new Set(['layout', 'compute', 'label']);
const renderFields = new Set([
  'layout',
  'vertex',
  'fragment',
  'primitive',
  'depthStencil',
  'multisample',
  'label',
]);
const computeStageFields = new Set(['module', 'entryPoint', 'constants']);
const vertexFields = new Set([...computeStageFields, 'buffers']);
const fragmentFields = new Set([...computeStageFields, 'targets']);
const primitiveFields = new Set(['topology', 'stripIndexFormat', 'frontFace', 'cullMode', 'unclippedDepth']);
const multisampleFields = new Set(['count', 'mask', 'alphaToCoverageEnabled']);
const depthFields = new Set([
  'format',
  'depthWriteEnabled',
  'depthCompare',
  'stencilFront',
  'stencilBack',
  'stencilReadMask',
  'stencilWriteMask',
  'depthBias',
  'depthBiasSlopeScale',
  'depthBiasClamp',
]);
const stencilFields = new Set(['compare', 'failOp', 'depthFailOp', 'passOp']);
const targetFields = new Set(['format', 'blend', 'writeMask']);
const blendFields = new Set(['color', 'alpha']);
const componentFields = new Set(['operation', 'srcFactor', 'dstFactor']);

/**
 * Capture an unknown compute request once, using actual owned layout/module handles.
 * @param owner Existing Backend for native identity/ownership checks.
 * @param options layout, compute {module,entryPoint,constants?}, optional debug-only label.
 * @returns Detached native request and stable CPU identity, with one temporary retained module reference.
 * @throws TypeError for unsupported/unsafe fields or non-current native ownership; native validates WGSL entry/constant semantics.
 */
export function captureComputePipeline(
  owner: PipelineDescriptorOwner,
  options: unknown
): CapturedPipeline<GPUComputePipelineDescriptor> {
  const raw = captureShaderFields(options, computeFields, 'Compute pipeline');
  const layout = _layout(owner, raw.layout);
  const stage = _stage(owner, raw.compute, 'compute', computeStageFields);
  const descriptor: GPUComputePipelineDescriptor = {
    layout: layout.layout,
    compute: stage.native,
    ..._label(raw.label),
  };
  stage.handle.acquire();
  return {
    descriptor,
    serializedIdentity: JSON.stringify([owner.deviceGeneration, layout.key, stage.identity]),
    modules: [stage.handle],
  };
}

/**
 * Capture render state and native stage identities before any hash/native await.
 * @param owner Existing Backend for native identity/ownership checks.
 * @param options layout, vertex {module,entryPoint,constants?,buffers?}, optional fragment/primitive/depthStencil/multisample/label.
 * @returns Detached native request/CPU identity and borrowed shader references; no native resource is created here.
 * @throws TypeError for unsupported/unsafe fields or non-current ownership; native validates remaining GPU descriptor semantics.
 */
export function captureRenderPipeline(
  owner: PipelineDescriptorOwner,
  options: unknown
): CapturedPipeline<GPURenderPipelineDescriptor> {
  const raw = captureShaderFields(options, renderFields, 'Render pipeline');
  const layout = _layout(owner, raw.layout);
  const vertex = _stage(owner, raw.vertex, 'vertex', vertexFields);
  const fragment =
    raw.fragment === undefined ? undefined : _stage(owner, raw.fragment, 'fragment', fragmentFields);
  const vertexRaw = vertex.raw;
  const buffers =
    vertexRaw.buffers === undefined ? [] : captureShaderData(vertexRaw.buffers, 'vertex.buffers');
  if (!Array.isArray(buffers)) {
    throw new TypeError('vertex.buffers must be an array.');
  }
  const primitive = _state(
    raw.primitive,
    primitiveFields,
    { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none', unclippedDepth: false },
    'primitive'
  ) as GPUPrimitiveState;
  const multisample = _state(
    raw.multisample,
    multisampleFields,
    { count: 1, mask: 0xffffffff, alphaToCoverageEnabled: false },
    'multisample'
  ) as GPUMultisampleState;
  const descriptor: GPURenderPipelineDescriptor = {
    layout: layout.layout,
    vertex: { ...vertex.native, buffers: buffers as (GPUVertexBufferLayout | null)[] },
    primitive,
    multisample,
    ..._label(raw.label),
  };
  let targets: (GPUColorTargetState | null)[] | undefined;
  let depthStencil: GPUDepthStencilState | undefined;
  if (fragment !== undefined) {
    targets = _targets(fragment.raw.targets);
    descriptor.fragment = { ...fragment.native, targets };
  }
  if (raw.depthStencil !== undefined) {
    const depth = _state(
      raw.depthStencil,
      depthFields,
      {
        stencilReadMask: 0xffffffff,
        stencilWriteMask: 0xffffffff,
        depthBias: 0,
        depthBiasSlopeScale: 0,
        depthBiasClamp: 0,
      },
      'depthStencil'
    );
    depthStencil = Object.freeze({
      ...depth,
      stencilFront: _state(
        depth.stencilFront,
        stencilFields,
        { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
        'stencilFront'
      ),
      stencilBack: _state(
        depth.stencilBack,
        stencilFields,
        { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
        'stencilBack'
      ),
    }) as unknown as GPUDepthStencilState;
    descriptor.depthStencil = depthStencil;
  }
  const modules = fragment === undefined ? [vertex.handle] : [vertex.handle, fragment.handle];
  for (const handle of modules) {
    handle.acquire();
  }
  return {
    descriptor,
    serializedIdentity: JSON.stringify([
      owner.deviceGeneration,
      layout.key,
      vertex.identity,
      fragment?.identity,
      buffers,
      targets,
      primitive,
      depthStencil,
      multisample,
    ]),
    modules,
  };
}

/**
 * @private Prepared layouts are already admitted data; only origin and actual owner lifetime need checking here.
 */
function _layout(owner: PipelineDescriptorOwner, value: unknown): PipelineLayoutRecord {
  if (!isPipelineLayoutRecord(value)) {
    throw new TypeError('Pipeline layout must be an original prepared layout record.');
  }
  if (value.owner !== owner || value.deviceGeneration !== owner.deviceGeneration) {
    throw new Error('Pipeline layout belongs to another owner or stale device generation.');
  }
  return value;
}
/**
 * @private Admit an explicit shader stage, derive its identity from the actual cache handle and capture only CPU specialization values.
 */
function _stage(
  owner: PipelineDescriptorOwner,
  value: unknown,
  stage: ShaderStage,
  fields: ReadonlySet<string>
): {
  raw: Record<string, unknown>;
  handle: ShaderModuleHandle;
  native: GPUProgrammableStage;
  identity: readonly unknown[];
} {
  const raw = captureShaderFields(value, fields, stage);
  const handle = raw.module;
  if (!owner.shaderModules.owns(handle)) {
    throw new TypeError(`${stage}.module must be an original module handle owned by this Backend.`);
  }
  if (
    handle.deviceGeneration !== owner.deviceGeneration ||
    handle.state !== 'ready' ||
    handle.module === undefined ||
    handle.compilationReport?.stage !== stage
  ) {
    throw new TypeError(`${stage}.module must be a ready matching stage in the current device generation.`);
  }
  if (typeof raw.entryPoint !== 'string' || raw.entryPoint.length === 0) {
    throw new TypeError(`${stage}.entryPoint must be a non-empty string.`);
  }
  const constants = _constants(raw.constants);
  const native = { module: handle.module, entryPoint: raw.entryPoint, constants };
  return { raw, handle, native, identity: [handle.moduleKey, raw.entryPoint, constants] };
}
/**
 * @private Labels affect diagnostics only and cannot change native cache identity.
 */
function _label(value: unknown): { label?: string } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== 'string') {
    throw new TypeError('Pipeline label must be a string.');
  }
  return { label: value };
}
/**
 * @private Capture known GPU state fields once; the native async factory remains responsible for GPU enum/format/semantic acceptance.
 */
function _state(
  value: unknown,
  fields: ReadonlySet<string>,
  defaults: Record<string, unknown>,
  path: string
): Record<string, unknown> {
  if (value === undefined) {
    return Object.freeze({ ...defaults });
  }
  const raw = captureShaderFields(value, fields, path);
  const defined: Record<string, unknown> = {};
  for (const name of Object.keys(raw).sort()) {
    if (raw[name] !== undefined) {
      defined[name] = raw[name];
    }
  }
  return Object.freeze({ ...defaults, ...(captureShaderData(defined, path) as Record<string, unknown>) });
}
/**
 * @private Specialization constants use a stable sorted finite-number dictionary, never native objects or executable accessors.
 */
function _constants(value: unknown): Record<string, number> {
  if (value === undefined) {
    return Object.freeze({});
  }
  const data = captureShaderData(value, 'constants');
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('Pipeline constants must be a number dictionary.');
  }
  const entries: [string, number][] = [];
  for (const name of Object.keys(data).sort()) {
    const item = (data as Record<string, unknown>)[name];
    if (typeof item !== 'number') {
      throw new TypeError('Pipeline constants must contain only finite numbers.');
    }
    entries.push([name, item]);
  }
  return Object.freeze(Object.fromEntries(entries));
}
/**
 * @private Capture render targets and blend defaults; target position, null holes and formats remain part of identity.
 */
function _targets(value: unknown): (GPUColorTargetState | null)[] {
  const data = captureShaderData(value, 'fragment.targets');
  if (!Array.isArray(data)) {
    throw new TypeError('fragment.targets must be an array.');
  }
  const targets = data.map((item) => {
    if (item === null) {
      return null;
    }
    const target = _state(item, targetFields, { writeMask: 15 }, 'target');
    if (target.blend !== undefined) {
      const blend = captureShaderFields(target.blend, blendFields, 'blend');
      const defaults = { operation: 'add', srcFactor: 'one', dstFactor: 'zero' };
      return Object.freeze({
        ...target,
        blend: Object.freeze({
          color: _state(blend.color, componentFields, defaults, 'blend.color'),
          alpha: _state(blend.alpha, componentFields, defaults, 'blend.alpha'),
        }),
      }) as unknown as GPUColorTargetState;
    }
    return target as unknown as GPUColorTargetState;
  });
  // WebGPU's sequence declarations are mutable TS arrays; WebIDL reads the frozen captured data without mutating it.
  Object.freeze(targets);
  return targets;
}
