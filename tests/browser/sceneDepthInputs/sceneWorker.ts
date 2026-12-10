/// <reference types="@webgpu/types" />
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import type { SceneFrameInputs } from '../../../src/render/pipeline/contracts/FrameView.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import { sceneDepthReconstructionLibrary } from '../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface ReadRequest {
  covered: boolean;
  rawOverride?: number;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  snapshot: SceneDepthSnapshot;
  group: GPUBindGroup;
}
let probe: { command: (request: Record<string, unknown>) => Promise<unknown> } | undefined;

/** Attach a diagnostic consumer to the actual production Backend. Only explicitly requested frames are read back.
 * @param backend Real Scene GPU owner, created by the actual Runtime.
 * @returns Probe control over native faults/readbacks; no model/Scene/Camera result is manufactured.
 */
async function _setup(backend: WebGPUBackend) {
  const owner = {};
  const device = backend.device;
  const data = new Float32Array(24);
  const params = backend.createBufferResource({
    size: 96,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const output = backend.createBufferResource({
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = backend.createBufferResource({
    size: 32,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const source = await createShaderSource({
    id: 'scene-depth/actual-frame-probe',
    stage: 'compute',
    entryPoints: ['main'],
    code:
      sceneDepthReconstructionLibrary.code +
      `
struct Params { inverseProjection: mat4x4f, viewport: vec4f, sampleInput: vec4f };
struct Output { position: vec4f, raw: vec4f };
@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> result: Output;
@compute @workgroup_size(1) fn main() {
 let pixel=vec2i(i32(params.sampleInput.x),i32(params.sampleInput.y));
 let sampled=textureLoad(depth,pixel,0);
 let raw=select(sampled,params.sampleInput.w,params.sampleInput.w>=0.0);
 let point=MZ_reconstructSceneDepth(vec2f(pixel)+vec2f(0.5),raw,params.viewport,params.inverseProjection,params.sampleInput.z>0.5);
 result.position=vec4f(point.positionEC,select(0.0,1.0,point.valid));
 result.raw=vec4f(raw,sampled,0,0);
}`,
  });
  const handle = await backend.shaderCompiler.acquireModule({ source });
  const same = await backend.shaderCompiler.acquireModule({ source });
  const pipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: handle.module!, entryPoint: 'main' },
  });
  backend.prepareIndexedDepth(owner);
  let encoder: GPUCommandEncoder | undefined;
  let pending: ReadRequest | undefined;
  let busy = false;
  let group: GPUBindGroup | undefined;
  let snapshot: SceneDepthSnapshot | undefined;
  let groups = 0;
  let firstInputs: SceneFrameInputs | undefined;
  let sameInputs = true;
  let released = false;
  let lastDraws: SceneFrameInputs['draws'] | undefined;
  let lastView: SceneFrameInputs['view'];
  const begin = backend.beginFrame;
  const end = backend.endFrame;
  backend.beginFrame = function () {
    encoder = begin.call(this);
    return encoder;
  };
  backend.endFrame = function () {
    const read = pending;
    pending = undefined;
    let evidence: Record<string, unknown> | undefined;
    if (read !== undefined) {
      const inputs = this.currentFrameInputs;
      if (
        inputs === undefined ||
        !inputs.depthEncoded ||
        inputs.view === undefined ||
        inputs.depth !== read.snapshot
      ) {
        throw new Error('Actual same-frame depth/view loan was not available.');
      }
      firstInputs ??= inputs;
      sameInputs &&= firstInputs === inputs;
      lastDraws = inputs.draws.slice();
      lastView = inputs.view;
      for (let i = 0; i < 16; i++) {
        data[i] = inputs.view.inverseProjection[i]!;
      }
      data.set([0, 0, read.snapshot.width, read.snapshot.height], 16);
      data.set(
        [
          Math.floor(read.snapshot.width / 2),
          Math.floor(read.snapshot.height / 2),
          Number(read.covered),
          read.rawOverride ?? -1,
        ],
        20
      );
      device.queue.writeBuffer(params, 0, data);
      const pass = encoder!.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, read.group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder!.copyBufferToBuffer(output, 0, readback, 0, 32);
      evidence = {
        projectionRevision: inputs.view.projectionRevision,
        viewRevision: inputs.view.viewRevision,
        convention: inputs.view.depthConvention,
        width: read.snapshot.width,
        height: read.snapshot.height,
        generation: read.snapshot.attachmentGeneration,
        draws: inputs.draws.length,
        sameInputs,
      };
    }
    try {
      end.call(this);
    } catch (error) {
      read?.reject(error);
      throw error;
    }
    if (read !== undefined) {
      // Bind evidence to this accepted transaction, before asynchronous map completion can observe later Scene submissions.
      const acceptedSubmission = this.frameSubmissionSerial;
      void (async () => {
        try {
          await readback.mapAsync(GPUMapMode.READ);
          const values = Array.from(new Float32Array(readback.getMappedRange()));
          readback.unmap();
          read.resolve({
            ...evidence,
            values,
            submission: acceptedSubmission,
            loanOutside: this.currentFrameInputs === undefined,
          });
        } catch (error) {
          read.reject(error);
        }
      })();
    }
  };
  /** Explicit test-side control; no request is sent unless the host asks for one. */
  async function command(request: Record<string, unknown>): Promise<unknown> {
    if (request.action === 'read') {
      if (busy || released) {
        throw new Error('Probe is busy or released.');
      }
      busy = true;
      try {
        const current = backend.prepareIndexedDepth(owner);
        if (current !== snapshot) {
          snapshot = current;
          group = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: current.view },
              { binding: 1, resource: { buffer: params } },
              { binding: 2, resource: { buffer: output } },
            ],
          });
          groups++;
        }
        return await new Promise((resolve, reject) => {
          pending = {
            covered: request.covered === true,
            ...(request.rawOverride === undefined ? {} : { rawOverride: request.rawOverride as number }),
            snapshot: current,
            group: group!,
            resolve,
            reject,
          };
        });
      } finally {
        busy = false;
      }
    }
    if (request.action === 'state') {
      const current = backend.prepareIndexedDepth(owner);
      return {
        generation: current.attachmentGeneration,
        width: current.width,
        height: current.height,
        sameSnapshot: current === snapshot,
        oldRejected: snapshot !== undefined && !backend.isSceneDepthSnapshot(snapshot),
        copyRejected: !backend.isSceneDepthSnapshot({ ...current }),
        currentAccepted: backend.isSceneDepthSnapshot(current),
        groups,
        moduleReuse: handle === same,
        loanOutside: backend.currentFrameInputs === undefined,
      };
    }
    if (request.action === 'failView') {
      const original = backend.createTextureView;
      backend.createTextureView = function (texture) {
        this.createTextureView = original;
        throw new Error('intentional depth resize view failure');
      };
      return true;
    }
    if (request.action === 'failSubmit') {
      if (lastDraws === undefined || lastView === undefined) {
        throw new Error('No actual previously observed model inputs.');
      }
      const submit = device.queue.submit;
      const before = backend.frameSubmissionSerial;
      device.queue.submit = () => {
        throw new Error('intentional depth submit failure');
      };
      let failure;
      try {
        backend.draw(lastDraws, lastView);
      } catch (error) {
        failure = String(error);
      } finally {
        device.queue.submit = submit;
      }
      return {
        failure,
        before,
        after: backend.frameSubmissionSerial,
        active: backend.frameActive,
        loanOutside: backend.currentFrameInputs === undefined,
      };
    }
    if (request.action === 'stale') {
      const current = backend.prepareIndexedDepth(owner);
      backend.invalidateDevice();
      let failure;
      try {
        backend.prepareIndexedDepth({});
      } catch (error) {
        failure = String(error);
      }
      return {
        failure,
        currentRejected: !backend.isSceneDepthSnapshot(current),
        loanOutside: backend.currentFrameInputs === undefined,
      };
    }
    if (request.action === 'release') {
      if (busy) {
        throw new Error('Probe readback still active.');
      }
      released = true;
      group = undefined;
      snapshot = undefined;
      lastDraws = undefined;
      lastView = undefined;
      backend.releaseIndexedDepth(owner);
      backend.shaderCompiler.release(handle);
      backend.shaderCompiler.release(same);
      for (const buffer of [params, output, readback]) {
        backend.releaseBufferResource(buffer);
      }
      return {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
      };
    }
    throw new Error('Unknown depth probe action.');
  }
  return { command };
}
const create = WebGPUBackend.create;
WebGPUBackend.create = async function (canvas, surface, color) {
  const backend = await create.call(this, canvas, surface, color);
  try {
    probe = await _setup(backend);
    return backend;
  } catch (error) {
    backend.destroy();
    throw error;
  }
};
const runtime = new SceneWorkerRuntime(scope);
/** Ordinary messages use actual production Runtime; the diagnostic port is isolated from the public Scene protocol. */
scope.onmessage = (event) => {
  if (event.data?.type === 'connectDepthProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = (message) => {
      void probe!.command(message.data as Record<string, unknown>).then(
        (result) => port.postMessage({ id: message.data.id, result }),
        (error) => port.postMessage({ id: message.data.id, error: String(error) })
      );
    };
    port.start();
  } else {
    void runtime.handleMessage(event.data);
  }
};
