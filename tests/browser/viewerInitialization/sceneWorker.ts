import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const gpu = navigator.gpu;
const requestAdapter = gpu.requestAdapter;
const counts = { copies: 0, completionRequests: 0, sceneSubmitCalls: 0 };
const held = new Promise<void>(() => {});

/** Instrument only native startup.The real copy and completion happen first;the test then holds that external completion boundary until Worker termination. */
gpu.requestAdapter = async function (this: GPU, options?: GPURequestAdapterOptions) {
  const adapter = (await requestAdapter.call(this, options))!;
  const requestDevice = adapter.requestDevice;
  adapter.requestDevice = async function (this: GPUAdapter, descriptor?: GPUDeviceDescriptor) {
    const device = await requestDevice.call(this, descriptor);
    const copy = device.queue.copyExternalImageToTexture;
    const done = device.queue.onSubmittedWorkDone;
    const submit = device.queue.submit;
    /** Forward the native external-image upload;no pixels or GPU API are substituted. */
    device.queue.copyExternalImageToTexture = function (this: GPUQueue, source, destination, size) {
      counts.copies++;
      copy.call(this, source, destination, size);
    };
    /** Report one finite diagnostic marker after real native work completes,then hold only the factory's completion Promise. */
    device.queue.onSubmittedWorkDone = async function (this: GPUQueue) {
      counts.completionRequests++;
      await done.call(this);
      scope.postMessage({
        __viewerInitialization: true,
        state: {
          ...counts,
          nativeCompletionReached: true,
          adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture },
        },
      });
      await held;
    };
    /** Observe real Scene submissions;the factory hold must precede their creation. */
    device.queue.submit = function (this: GPUQueue, buffers) {
      counts.sceneSubmitCalls++;
      submit.call(this, buffers);
    };
    return device;
  };
  return adapter;
};

const runtime = new SceneWorkerRuntime(scope);
/** Use the unchanged production protocol/runtime;only the native initialization wait above is externally held. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
