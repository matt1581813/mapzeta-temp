import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { MeshoptGpuDecoder } from '../../../src/render/gpu/codecs/MeshoptGpuDecoder.js';
import type { MeshoptGpuInput } from '../../../src/render/gpu/codecs/MeshoptGpuDecoder.js';

const scope = self as DedicatedWorkerGlobalScope;
let backend: WebGPUBackend;
let decoder: MeshoptGpuDecoder;
let queries: GPUQuerySet | undefined;
let queryResolve: GPUBuffer | undefined;
let queryReadback: GPUBuffer | undefined;
scope.onmessage = ({ data }) => {
  void (async () => {
    let result: unknown;
    if (data.type === 'start') {
      const request = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = function (descriptor) {
        const features = new Set(descriptor?.requiredFeatures ?? []);
        if (this.features.has('timestamp-query')) {
          features.add('timestamp-query');
        }
        return request.call(this, { ...descriptor, requiredFeatures: [...features] });
      };
      try {
        backend = await WebGPUBackend.create(
          data.canvas,
          { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
          { r: 0, g: 0, b: 0, a: 1 }
        );
      } finally {
        GPUAdapter.prototype.requestDevice = request;
      }
      backend.initializeBufferManager({ budgetBytes: 32 * 1024 * 1024, maximumBackings: 32 });
      if (backend.device.features.has('timestamp-query')) {
        queries = backend.device.createQuerySet({ type: 'timestamp', count: 4 });
        queryResolve = backend.createBufferResource({
          size: 32,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        });
        queryReadback = backend.createBufferResource({
          size: 32,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
        });
        const create = backend.createTextureWorkEncoder.bind(backend);
        backend.createTextureWorkEncoder = () => {
          const encoder = create();
          const begin = encoder.beginComputePass.bind(encoder);
          const finish = encoder.finish.bind(encoder);
          let measured = 0;
          encoder.beginComputePass = (descriptor) => {
            if (descriptor?.label?.includes(' / meshopt ')) {
              const phase = descriptor.label.endsWith('decode') ? 0 : 2;
              measured++;
              return begin({
                ...descriptor,
                timestampWrites: {
                  querySet: queries!,
                  beginningOfPassWriteIndex: phase,
                  endOfPassWriteIndex: phase + 1,
                },
              });
            }
            return begin(descriptor);
          };
          encoder.finish = (descriptor) => {
            if (measured === 2) {
              encoder.resolveQuerySet(queries!, 0, 4, queryResolve!, 0);
              encoder.copyBufferToBuffer(queryResolve!, 0, queryReadback!, 0, 32);
            }
            return finish(descriptor);
          };
          return encoder;
        };
      }
      decoder = await MeshoptGpuDecoder.create(backend);
      result = {
        adapter: { vendor: backend.adapterInfo.vendor, architecture: backend.adapterInfo.architecture },
        diagnosticBuffers: backend.bufferCount,
        timestampSupported: queries !== undefined,
      };
    } else if (data.type === 'decode') {
      const input = data.input as MeshoptGpuInput;
      const started = performance.now();
      const block =
        data.chunks === undefined ? await decoder.decode(input) : await decoder.decodeChunks(data.chunks);
      const decodedMs = performance.now() - started;
      let gpu: { decodeMs: number; integrityMs: number } | undefined;
      if (queryReadback !== undefined) {
        await queryReadback.mapAsync(GPUMapMode.READ);
        try {
          const values = new BigUint64Array(queryReadback.getMappedRange());
          gpu = {
            decodeMs: Number(values[1]! - values[0]!) / 1e6,
            integrityMs: Number(values[3]! - values[2]!) / 1e6,
          };
        } finally {
          queryReadback.unmap();
        }
      }
      const readback = backend.createBufferResource({
        size: block.buffer.size,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      try {
        const encoder = backend.createTextureWorkEncoder();
        encoder.copyBufferToBuffer(block.buffer, 0, readback, 0, block.buffer.size);
        backend.submitTextureWork(encoder);
        await readback.mapAsync(GPUMapMode.READ);
        try {
          const actual = new Uint8Array(readback.getMappedRange(), 0, block.byteLength);
          const expected = new Uint8Array(data.expected as ArrayBuffer);
          let different = 0;
          for (let index = 0; index < actual.length; index++) {
            different += Number(actual[index] !== expected[index]);
          }
          result = { different, bytes: actual.length, decodedMs, gpu };
        } finally {
          readback.unmap();
        }
      } finally {
        block.release();
        backend.releaseBufferResource(readback);
      }
    } else if (data.type === 'reject') {
      let message = '';
      try {
        const block = await decoder.decode(data.input);
        block.release();
      } catch (error) {
        message = String(error);
      }
      result = { message, buffers: backend.bufferCount };
    } else if (data.type === 'destroy') {
      await decoder.destroy();
      queries?.destroy();
      if (queryResolve !== undefined) {
        backend.releaseBufferResource(queryResolve);
      }
      if (queryReadback !== undefined) {
        backend.releaseBufferResource(queryReadback);
      }
      result = {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
      };
      backend.destroy();
    } else {
      throw new Error('Unknown meshopt GPU test command.');
    }
    scope.postMessage({ type: 'result', id: data.id, result });
    if (data.type === 'destroy') {
      scope.close();
    }
  })().catch((error) =>
    scope.postMessage({
      type: 'failure',
      id: data.id,
      message: error instanceof Error ? error.stack : String(error),
    })
  );
};
