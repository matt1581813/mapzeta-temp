import type { FrameTask } from '../scheduling/FrameTaskQueue.js';
import type { Clock } from '@cesium/core';
import type { WorkerCamera } from './CameraProtocol.js';

/** Mutable Worker-owned linear RGBA value; stable storage shared with the GPU clear descriptor. */
export interface SceneBackgroundColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Current user-task surface. No native GPU encoder or unimplemented scene feature is exposed. */
export interface WorkerTaskScene {
  readonly backgroundColor: SceneBackgroundColor;
  readonly frameNumber: number;
  readonly timestamp: number;
  /** Native Clock is Worker-local; its events do not traverse the main-thread bridge. */
  readonly clock: Clock;
  readonly camera: WorkerCamera;
}

/** Declarative code registration loaded once in the Scene Worker during initialization. */
export interface WorkerTaskModuleRegistration {
  readonly moduleId: string;
  readonly version: string;
  readonly url: string;
}

/** Module identity plus application-owned cloneable options captured by native postMessage. */
export interface WorkerTaskReference {
  readonly moduleId: string;
  readonly version: string;
  readonly options: unknown;
}

/** A user module creates each synchronous task once, outside the frame loop. */
export interface WorkerTaskModule {
  /**
   * @param options Application options; the module validates its own schema at this creation boundary.
   * @returns A stable synchronous task.
   */
  createTask(options: unknown): FrameTask<WorkerTaskScene>;
}

/** Explicit registration/configuration changes, never a per-frame command stream. */
export type FrameTaskOperation =
  | {
      readonly type: 'addWorkerTask';
      readonly id: number;
      readonly module: WorkerTaskReference;
      readonly once: boolean;
    }
  | { readonly type: 'removeWorkerTask'; readonly id: number }
  | { readonly type: 'setMainFrameTasks'; readonly enabled: boolean; readonly intervalFrames: number };

/**
 * Validate a module reference at registration or Worker ingress, without cloning options again.
 * @param value Unknown external identity and required options field.
 * @returns The admitted reference, owned by the receiving operation.
 * @throws TypeError for missing identity/options or a function instead of a descriptor.
 */
export function readWorkerTaskReference(value: unknown): WorkerTaskReference {
  const record = _record(value);
  _identity(record.moduleId);
  _identity(record.version);
  if (!('options' in record)) {
    throw new TypeError('Worker task options are required; use {} when empty');
  }
  return value as WorkerTaskReference;
}

/**
 * Admit explicit module declarations once before Worker startup.
 * @param value External array of module ID, version and module URL declarations.
 * @returns Admitted declarations; URL resolution occurs at the browser API boundary.
 * @throws TypeError for malformed or duplicate identities.
 */
export function readWorkerTaskModules(value: unknown): readonly WorkerTaskModuleRegistration[] {
  if (!Array.isArray(value)) {
    throw new TypeError('workerTaskModules must be an array');
  }
  const versions = new Map<string, Set<string>>();
  for (const item of value) {
    const record = _record(item);
    _identity(record.moduleId);
    _identity(record.version);
    _identity(record.url);
    let registered = versions.get(record.moduleId as string);
    if (registered === undefined) {
      registered = new Set();
      versions.set(record.moduleId as string, registered);
    }
    if (registered.has(record.version as string)) {
      throw new TypeError('Duplicate Worker task module identity');
    }
    registered.add(record.version as string);
  }
  return value as readonly WorkerTaskModuleRegistration[];
}

/**
 * Admit a task mutation at the Worker wire boundary.
 * @param value Structured-cloned command with its operation fields.
 * @returns The admitted operation; internal frame execution performs no schema checks.
 * @throws TypeError for an unknown operation or invalid registration/configuration.
 */
export function readFrameTaskOperation(value: unknown): FrameTaskOperation {
  const record = _record(value);
  switch (record.type) {
    case 'addWorkerTask':
      readWorkerTaskReference(record.module);
      if (typeof record.once !== 'boolean') {
        throw new TypeError('Task once must be boolean');
      }
      _positiveInteger(record.id);
      break;
    case 'removeWorkerTask':
      _positiveInteger(record.id);
      break;
    case 'setMainFrameTasks':
      if (typeof record.enabled !== 'boolean') {
        throw new TypeError('Task subscription enabled must be boolean');
      }
      _positiveInteger(record.intervalFrames);
      break;
    default:
      throw new TypeError('Unknown frame task operation');
  }
  return value as FrameTaskOperation;
}

/**
 * @private Decode an external object once at a registration/wire boundary.
 */
function _record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Expected a frame task descriptor');
  }
  return value as Record<string, unknown>;
}

/**
 * @private Validate opaque module identities and URLs without coercion.
 */
function _identity(value: unknown): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('Worker module identity and URL must be nonempty strings');
  }
}

/**
 * @private Validate registration-time task IDs and cadence configuration.
 */
function _positiveInteger(value: unknown): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('Task identity and interval must be positive integers');
  }
}
