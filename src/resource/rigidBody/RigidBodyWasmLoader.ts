import { RIGID_BODY_ABI_VERSION } from '../../shared/protocol/RigidBodyProtocol.js';

/** Exact ABI v1 export surface of `packages/rigidBodyWasm` (zero JS glue). */
export interface RigidBodyWasmExports {
  readonly memory: WebAssembly.Memory;
  rb_abi_version(): number;
  rb_alloc(byteLen: number, align: number): number;
  rb_free(ptr: number, byteLen: number, align: number): void;
  rb_world_create(gx: number, gy: number, gz: number, fixedDt: number): number;
  rb_world_destroy(worldId: number): number;
  rb_world_reset(worldId: number): number;
  rb_world_set_gravity(worldId: number, gx: number, gy: number, gz: number): number;
  rb_world_set_impact_thresholds(worldId: number, minImpulse: number, minClosingSpeed: number): number;
  rb_static_set_ground(
    worldId: number,
    nx: number,
    ny: number,
    nz: number,
    offset: number,
    restitution: number,
    friction: number
  ): number;
  rb_static_add_trimesh(
    worldId: number,
    staticKey: number,
    vertsPtr: number,
    vertCount: number,
    indicesPtr: number,
    indexCount: number,
    restitution: number,
    friction: number
  ): number;
  rb_static_remove(worldId: number, staticKey: number): number;
  rb_body_add_batch(
    worldId: number,
    descPtr: number,
    count: number,
    hullVertsPtr: number,
    hullVertsTotalFloats: number
  ): number;
  rb_body_remove_batch(worldId: number, slotsPtr: number, count: number): number;
  rb_apply_impulse_batch(worldId: number, impulsesPtr: number, count: number): number;
  rb_step_fixed(worldId: number, subSteps: number): number;
  rb_world_tick(worldId: number): number;
  rb_world_body_count(worldId: number): number;
  rb_export_poses(worldId: number, outPtr: number, maxCount: number, onlyAwakeOrDirty: number): number;
  rb_export_impacts(worldId: number, outPtr: number, maxCount: number): number;
}

export interface LoadedRigidBodyWasm {
  readonly exports: RigidBodyWasmExports;
  readonly abiVersion: number;
  readonly byteLength: number;
}

export interface RigidBodyWasmLoadOptions {
  readonly wasmUrl?: string | undefined;
  readonly wasmBytes?: ArrayBuffer | undefined;
}

const REQUIRED_FUNCTIONS: readonly (keyof Omit<RigidBodyWasmExports, 'memory'>)[] = [
  'rb_abi_version',
  'rb_alloc',
  'rb_free',
  'rb_world_create',
  'rb_world_destroy',
  'rb_world_reset',
  'rb_world_set_gravity',
  'rb_world_set_impact_thresholds',
  'rb_static_set_ground',
  'rb_static_add_trimesh',
  'rb_static_remove',
  'rb_body_add_batch',
  'rb_body_remove_batch',
  'rb_apply_impulse_batch',
  'rb_step_fixed',
  'rb_world_tick',
  'rb_world_body_count',
  'rb_export_poses',
  'rb_export_impacts',
];

const _compiledModuleByUrl = new Map<string, Promise<{ module: WebAssembly.Module; byteLength: number }>>();

/** Resolve the deployed WASM asset relative to `dist/workers/resourceWorker.js`. */
export function defaultRigidBodyWasmUrl(): string {
  return new URL('../assets/wasm/mapzeta_rigid_body_wasm.wasm', import.meta.url).href;
}

function _validateExports(raw: WebAssembly.Exports): RigidBodyWasmExports {
  if (!(raw.memory instanceof WebAssembly.Memory)) {
    throw new Error('Rigid-body WASM module is missing exported WebAssembly.Memory.');
  }
  for (const name of REQUIRED_FUNCTIONS) {
    if (typeof raw[name] !== 'function') {
      throw new Error(`Rigid-body WASM module is missing required export "${name}".`);
    }
  }
  const exports = raw as unknown as RigidBodyWasmExports;
  const abiVersion = exports.rb_abi_version();
  if (abiVersion !== RIGID_BODY_ABI_VERSION) {
    throw new Error(
      `Rigid-body WASM ABI version mismatch: expected ${RIGID_BODY_ABI_VERSION}, got ${abiVersion}.`
    );
  }
  return exports;
}

async function _compileFromUrl(url: string): Promise<{ module: WebAssembly.Module; byteLength: number }> {
  let cached = _compiledModuleByUrl.get(url);
  if (cached === undefined) {
    cached = (async () => {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(
          `Failed to fetch rigid-body WASM (${response.status} ${response.statusText}): ${url}`
        );
      }
      const bytes = await response.arrayBuffer();
      const module = await WebAssembly.compile(bytes);
      return { module, byteLength: bytes.byteLength };
    })().catch((error: unknown) => {
      _compiledModuleByUrl.delete(url);
      throw error;
    });
    _compiledModuleByUrl.set(url, cached);
  }
  return cached;
}

/**
 * Instantiate an isolated rigid-body WASM instance (owning its own linear memory & Rapier registry).
 * Supports both browser URL loading (with compiled-module caching) and direct ArrayBuffer injection in tests.
 */
export async function loadRigidBodyWasm(
  options: RigidBodyWasmLoadOptions = {}
): Promise<LoadedRigidBodyWasm> {
  if (options.wasmBytes !== undefined) {
    const byteLength = options.wasmBytes.byteLength;
    const { instance } = await WebAssembly.instantiate(options.wasmBytes, {});
    const exports = _validateExports(instance.exports);
    return { exports, abiVersion: RIGID_BODY_ABI_VERSION, byteLength };
  }

  const url = options.wasmUrl ?? defaultRigidBodyWasmUrl();
  const { module, byteLength } = await _compileFromUrl(url);
  const instance = await WebAssembly.instantiate(module, {});
  const exports = _validateExports(instance.exports);
  return { exports, abiVersion: RIGID_BODY_ABI_VERSION, byteLength };
}
