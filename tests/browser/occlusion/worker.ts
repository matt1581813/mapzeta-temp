import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { OcclusionPass, type OcclusionBatch } from '../../../src/render/features/occlusion/OcclusionPass.js';
import { NaniteHzbPyramid } from '../../../src/render/features/virtualGeometry/unified/NaniteHzbPyramid.js';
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
    const hzb = await NaniteHzbPyramid.create(backend);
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
      hzb.ensureForDepth(input);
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
      const batchBounds = backend.createBufferResource({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const rows = new Float32Array(16);
      const packed = new Uint32Array(rows.buffer);
      packed[5] = 36;
      packed[6] = 1; // historyValid=1
      packed[7] = 12; // firstIndex preserved
      rows.set([0, 0, 1, 1, 0.875], 8);
      packed[13] = 6;
      packed[14] = 1;
      packed[15] = 48;
      const postRows = new Float32Array(rows);
      const indexed: OcclusionBatch = {
        bounds: backend.createBufferResource({
          size: 64,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        }),
        postBounds: backend.createBufferResource({
          size: 64,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        }),
        args: backend.createBufferResource({
          size: 80, // 2 draws * 20B Main + 2 draws * 20B Post
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
        }),
        rows,
        postRows,
      };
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
        size: 84,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const observed: Record<string, number> = {};
      for (const [name, z, hole, expectedVisible, rect] of [
        ['fully covered', 0.5, null, 0],
        ['equal depth', 0.75, null, 1],
        ['nearer candidate', 0.875, null, 1],
        ['near plane overlap', 1, null, 1],
        ['interior hole', 0.5, [31, 17], 1],
        ['last pixel hole', 0.5, [64, 36], 1],
        ['covered partial rectangle', 0.5, null, 0, [0.29, 0.28, 0.7, 0.74]],
        ['cross-texel interior hole', 0.5, [32, 18], 1, [0.29, 0.28, 0.7, 0.74]],
        ['wide footprint interior hole', 0.5, [24, 12], 1, [0.21, 0.17, 0.68, 0.82]],
        ['odd edge partial hole', 0.5, [64, 36], 1, [0.94, 0.89, 1, 1]],
        ['subpixel hole', 0.5, [17, 9], 1, [17.1 / 65, 9.1 / 37, 17.9 / 65, 9.9 / 37]],
        ['occluder returns', 0.5, null, 0],
        ['empty next frame', 0.5, null, 1],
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
        const hzbPass = enc.beginComputePass();
        hzb.encodeBuild(hzbPass);
        hzbPass.end();

        const projected = rect ?? [0, 0, 1, 1];
        d.queue.writeBuffer(batchBounds, 0, new Float32Array([...projected, z, 0, 0, 0]));
        rows.set(projected, 0);
        rows[4] = z;
        postRows.set(projected, 0);
        postRows[4] = z;

        const mainPass = enc.beginComputePass();
        stage.maskPrimitivesMain(mainPass, hzb.pyramidView!, indexed, rows);
        mainPass.end();
        const postPass = enc.beginComputePass();
        stage.maskPrimitivesPost(postPass, hzb.pyramidView!, indexed, postRows);
        postPass.end();

        const wide = enc.beginComputePass();
        wide.setPipeline(probe);
        wide.setBindGroup(
          0,
          d.createBindGroup({
            layout: probe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: hzb.pyramidView! },
              { binding: 1, resource: { buffer: batchBounds } },
              { binding: 2, resource: { buffer: probeResult } },
            ],
          })
        );
        wide.dispatchWorkgroups(1);
        wide.end();
        enc.copyBufferToBuffer(indexed.args, 0, read, 0, 80);
        enc.copyBufferToBuffer(probeResult, 0, read, 80, 4);
        d.queue.submit([enc.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const result = new Uint32Array(read.getMappedRange()).slice();
        read.unmap();
        if (result[20] !== Number(expectedVisible === 0)) {
          throw Error(name + ' incorrect 4x4 visibility');
        }
        // Main args: draw0 [36, expectedVisible, 12, 0, 0], draw1 [6, 1, 48, 0, 0]
        // Post args: draw0 [36, 0, 12, 0, 0] (since same HZB: either already visible in Main or still occluded in Post), draw1 [6, 0, 48, 0, 0]
        const expectedMain = [36, expectedVisible, 12, 0, 0, 6, 1, 48, 0, 0];
        if (!expectedMain.every((value, i) => result[i] === value)) {
          throw Error(name + ' indexed Main args: ' + result.slice(0, 10));
        }
        const expectedPost = [36, 0, 12, 0, 0, 6, 0, 48, 0, 0];
        if (!expectedPost.every((value, i) => result[10 + i] === value)) {
          throw Error(name + ' indexed Post args: ' + result.slice(10, 20));
        }
        observed[name] = result[1]!;
      }
      stage.releaseBatch(indexed);
      return observed;
    } finally {
      hzb.destroy();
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
