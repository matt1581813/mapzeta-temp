import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { OcclusionPass } from '../../../src/render/features/occlusion/OcclusionPass.js';
import { verifyNativeClusters } from './nativeClusters.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';

import depthTest from '../../../src/render/features/occlusion/shaders/fullyOccluded.wgsl';

const scope = self as unknown as DedicatedWorkerGlobalScope;

async function verify() {
  const width = 65;
  const height = 37;
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(width, height),
    { width, height, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  try {
    const stage = await OcclusionPass.create(backend);
    try {
      const d = backend.device;
      const depth = backend.createTextureResource({
        size: [width, height],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      const input: SceneDepthSnapshot = {
        texture: depth,
        view: backend.createTextureView(depth),
        width,
        height,
        format: 'depth32float',
        sampleCount: 1,
        attachmentGeneration: 1,
        deviceGeneration: 1,
      };
      const module = d.createShaderModule({
        code: `@vertex fn v(@builtin(vertex_index)i:u32)->@builtin(position)vec4f{
        return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0.,1.);
      }`,
      });
      const punch = await d.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'v' },
        depthStencil: { format: 'depth32float', depthCompare: 'always', depthWriteEnabled: true },
      });
      const args = backend.createBufferResource({
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      d.queue.writeBuffer(args, 0, new Uint32Array([36, 7, 512, 0]));
      const batch = {
        args: backend.createBufferResource({
          size: 16,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
        }),
        bounds: backend.createBufferResource({
          size: 32,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        }),
      };
      const indexed = {
        bounds: backend.createBufferResource({
          size: 64,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        }),
        args: backend.createBufferResource({
          size: 40,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
        }),
      };
      const rows = new Float32Array([0, 0, 1, 1, 0.5, 0, 0, 0, 0, 0, 1, 1, 0.875, 0, 0, 0]);
      const packed = new Uint32Array(rows.buffer);
      packed[5] = 36;
      packed[13] = 6;
      const probe = await d.createComputePipelineAsync({
        layout: 'auto',
        compute: {
          module: d.createShaderModule({
            code:
              depthTest +
              `
@group(0) @binding(1) var<uniform> box:array<vec4f,2>;
          @group(0) @binding(2) var<storage,read_write> hidden:u32;
          @compute @workgroup_size(1) fn probe(){hidden=u32(footprintOccluded(box[0],box[1].x,true));}`,
          }),
          entryPoint: 'probe',
        },
      });
      const probeResult = backend.createBufferResource({
        size: 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      const read = backend.createBufferResource({
        size: 60,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const observed: Record<string, number> = {};
      for (const [name, z, hole, expected, rect] of [
        ['fully covered', 0.5, null, 0],
        ['equal depth', 0.75, null, 7],
        ['nearer candidate', 0.875, null, 7],
        ['near plane overlap', 1, null, 7],
        ['interior hole', 0.5, [31, 17], 7],
        ['last pixel hole', 0.5, [64, 36], 7],
        ['covered partial rectangle', 0.5, null, 0, [0.29, 0.28, 0.7, 0.74]],
        ['cross-texel interior hole', 0.5, [32, 18], 7, [0.29, 0.28, 0.7, 0.74]],
        ['wide footprint interior hole', 0.5, [24, 12], 7, [0.21, 0.17, 0.68, 0.82]],
        ['odd edge partial hole', 0.5, [64, 36], 7, [0.94, 0.89, 1, 1]],
        ['subpixel hole', 0.5, [17, 9], 7, [17.1 / 65, 9.1 / 37, 17.9 / 65, 9.9 / 37]],
        ['occluder returns', 0.5, null, 0],
        ['empty next frame', 0.5, null, 7],
      ] as const) {
        const enc = d.createCommandEncoder();
        const wall = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: input.view,
            depthClearValue: name === 'empty next frame' ? 0 : 0.75,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
          },
        });
        if (hole) {
          wall.setPipeline(punch);
          wall.setScissorRect(hole[0], hole[1], 1, 1);
          wall.draw(3);
        }
        wall.end();
        const pass = stage.begin(enc, input);
        const projected = rect ?? [0, 0, 1, 1];
        stage.mask(pass, args, batch, new Float32Array([...projected, z, 0, 0, 0]));
        rows.set(projected);
        rows[4] = z;
        stage.maskPrimitives(pass, indexed, rows);
        pass.end();
        const wide = enc.beginComputePass();
        wide.setPipeline(probe);
        wide.setBindGroup(
          0,
          d.createBindGroup({
            layout: probe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: stage.pyramidView },
              { binding: 1, resource: { buffer: batch.bounds } },
              { binding: 2, resource: { buffer: probeResult } },
            ],
          })
        );
        wide.dispatchWorkgroups(1);
        wide.end();
        enc.copyBufferToBuffer(probeResult, 0, read, 56, 4);
        enc.copyBufferToBuffer(indexed.args, 0, read, 16, 40);
        enc.copyBufferToBuffer(batch.args, 0, read, 0, 16);
        d.queue.submit([enc.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const result = new Uint32Array(read.getMappedRange()).slice();
        read.unmap();
        if (result[14] !== Number(expected === 0)) {
          throw Error(name + ' incorrect 4x4 visibility');
        }
        if (result[0] !== 36 || result[1] !== expected || result[2] !== 512 || result[3] !== 0) {
          throw new Error(name + ' got indirect ' + result);
        }
        const expectedArgs = [36, Number(expected !== 0), 0, 0, 0, 6, 1, 0, 0, 0];
        if (!expectedArgs.every((value, i) => result[4 + i] === value)) {
          throw Error(name + ' indexed primitive args: ' + result.slice(4));
        }
        observed[name] = result[1]!;
      }
      return { ...observed, opaqueClusters: await verifyNativeClusters(d, stage, input) };
    } finally {
      stage.destroy();
    }
  } finally {
    backend.destroy();
  }
}
scope.onmessage = () => {
  void verify().then(
    (result) => scope.postMessage({ result }),
    (error) => scope.postMessage({ error: String(error) })
  );
};
