import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
interface Access {
  readonly _backend: WebGPUBackend;
  readonly _environment:
    | {
        readonly _preparation: unknown;
        readonly _ready: unknown;
        readonly _needsPrepare: boolean;
        readonly _imageryComposition: boolean;
        readonly _current: { readonly source: { readonly format: string } } | undefined;
      }
    | undefined;
  readonly _imagery: { readonly _pool: ImageryTextureArrayPool } | undefined;
}
const access = runtime as unknown as Access;

/** Inspect the actual raw-color preparation boundary without changing any GPU factory or rendering method.
 * @returns Native preparation readiness,current source format,accepted serial and actual array-pool counters. Called only by finite functional observations.
 * @throws Actual owner access errors;no rendering or completion wait is added.
 */
export function inspectDiscardPreparation() {
  const environment = access._environment;
  return {
    ready:
      environment === undefined ||
      (environment._preparation === undefined &&
        environment._ready === undefined &&
        !environment._needsPrepare &&
        (!environment._imageryComposition || environment._current?.source.format === 'rgba16float')),
    source: environment?._current?.source.format,
    serial: access._backend.frameSubmissionSerial,
    pool: access._imagery === undefined ? undefined : { ...access._imagery._pool.statistics },
  };
}

/** Forward ordinary public commands to the production runtime;native Worker rAF and queue.submit remain unchanged. */
scope.onmessage = (event: MessageEvent<unknown>): void => {
  void runtime.handleMessage(event.data);
};
