import type { OcclusionPass } from '../../../src/render/features/occlusion/OcclusionPass.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';

/** Exercise real bounds, compaction across wave boundaries, and re-binning in reverse order. */
export async function verifyNativeClusters(
  device: GPUDevice,
  stage: OcclusionPass,
  depth: SceneDepthSnapshot
): Promise<number[]> {
  await stage.prepareClusterPrograms();
  const count = 131;
  const owned: GPUBuffer[] = [];
  function buffer(
    data: Uint32Array<ArrayBuffer> | Float32Array<ArrayBuffer>,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  ) {
    const gpu = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
    owned.push(gpu);
    device.queue.writeBuffer(gpu, 0, data);
    return gpu;
  }
  function group(pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUTextureView)[]) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map((resource, binding) => ({
        binding,
        resource: resource instanceof GPUBuffer ? { buffer: resource } : resource,
      })),
    });
  }
  const identity = new Float32Array(16);
  for (let i = 0; i < 16; i += 5) {
    identity[i] = 1;
  }
  const positions = new Float32Array(count * 9);
  const records = new Uint32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const z = i % 2 === 0 ? 0.25 : 0.875;
    positions.set([-0.1, -0.1, z, 0.1, -0.1, z, 0, 0.1, z], i * 9);
    records.set([i * 3, 1], 2 * i);
  }
  try {
    const indices = buffer(Uint32Array.from({ length: count * 3 }, (_, i) => i));
    const refs = buffer(records);
    const bins = buffer(new Uint32Array([count, count, 0, count]));
    const bounds = buffer(new Float32Array(count * 8));
    const offset = buffer(new Uint32Array(4), GPUBufferUsage.UNIFORM);
    const last = new Uint32Array(count * 3);
    for (let i = 0; i < count; i++) {
      last[count + i] = i;
    }
    const history = buffer(last);
    const visible = buffer(
      new Uint32Array((count + 1) * 2),
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    );
    const args = buffer(new Uint32Array(8), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const placement = buffer(new Uint32Array(16));
    const matrix = buffer(identity);
    const camera = new Float32Array(24);
    camera.set(identity);
    camera[19] = 1;
    const view = buffer(camera, GPUBufferUsage.UNIFORM);
    const boundsGroup = group(stage.clusterBoundsPipeline, [
      buffer(positions),
      indices,
      refs,
      bins,
      bounds,
      offset,
      history,
    ]);
    const out = device.createBuffer({
      size: 32 + count * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    owned.push(out);
    const observed: number[] = [];
    for (const mode of ['wall', 'rebin', 'exposed'] as const) {
      const encoder = device.createCommandEncoder();
      if (mode === 'rebin') {
        const remap = new Uint32Array(count);
        for (let i = 0; i < count; i++) {
          const j = count - 1 - i;
          records.set([3 * j, 1], 2 * i);
          remap[i] = j;
        }
        device.queue.writeBuffer(refs, 0, records);
        device.queue.writeBuffer(history, count * 4, remap);
      }
      for (const recovery of [false, true]) {
        encoder
          .beginRenderPass({
            colorAttachments: [],
            depthStencilAttachment: {
              view: depth.view,
              depthLoadOp: 'clear',
              depthStoreOp: 'store',
              depthClearValue: mode === 'exposed' && recovery ? 0 : 0.75,
            },
          })
          .end();
        const pass = stage.begin(encoder, depth);
        if (!recovery) {
          pass.setPipeline(stage.clusterBoundsPipeline);
          pass.setBindGroup(0, boundsGroup);
          pass.dispatchWorkgroups(1);
        }
        const pipeline = recovery ? stage.clusterFilterPipeline : stage.clusterMainPipeline;
        pass.setPipeline(pipeline);
        pass.setBindGroup(
          0,
          group(pipeline, [
            stage.pyramidView,
            refs,
            bins,
            bounds,
            placement,
            matrix,
            visible,
            args,
            view,
            offset,
            history,
          ])
        );
        pass.dispatchWorkgroups(1);
        pass.end();
      }
      encoder.copyBufferToBuffer(args, 0, out, 0, 32);
      encoder.copyBufferToBuffer(visible, 0, out, 32, count * 8);
      device.queue.submit([encoder.finish()]);
      await out.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(out.getMappedRange()).slice();
      out.unmap();
      const ordered = Array.from({ length: count }, (_, i) => (mode === 'wall' ? i : count - 1 - i));
      const main = ordered.filter((i) => i % 2 === 1);
      const recovered = mode === 'exposed' ? ordered.filter((i) => i % 2 === 0) : [];
      const ids = [...main, ...recovered];
      if (
        words[1] !== main.length ||
        words[5] !== recovered.length ||
        !ids.every((id, k) => words[8 + 2 * k] === id * 3 && words[9 + 2 * k] === 1)
      ) {
        throw Error('Nanite ' + mode + ' incorrect main/recovery membership: ' + [words[1], words[5]]);
      }
      observed.push(ids.length);
    }

    // A hidden parent must leave its child untouched until current-frame depth reopens it.
    // The second page is resident but has no member in the accepted LOD cut.
    const parentBase = 4;
    const pageCount = 2;
    const rows = new Float32Array(48);
    const words = new Uint32Array(rows.buffer);
    for (const row of [0, 2, 4, 6]) {
      rows.set([-0.1, -0.1, 0.25, 1, 0.1, 0.1, 0.25, 0], row * 4);
    }
    rows[3] = rows[11] = 7;
    rows[7] = 1 + parentBase / 2;
    words.set([0, 1, 1, 0, 1, 1, 1, 0], 40);
    const tree = buffer(rows, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const epochs = buffer(new Uint32Array([5, 4]));
    const cut = buffer(new Uint32Array([4, 5, parentBase, pageCount]), GPUBufferUsage.UNIFORM);
    const queue = buffer(
      new Uint32Array(4 + pageCount + 2),
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    );
    const indirect = buffer(
      new Uint32Array(3),
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
    );
    const finishGroup = group(stage.finishRecoveryQueuePipeline, [queue, indirect]);
    const tallerParent = buffer(new Float32Array([0.875]), GPUBufferUsage.COPY_SRC);
    const stride = rows.byteLength + 20;
    const snapshots = device.createBuffer({
      size: 8 * stride,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    owned.push(snapshots);
    const command = device.createCommandEncoder();
    const membership = command.beginComputePass();
    membership.setPipeline(stage.parentCutPipeline);
    membership.setBindGroup(0, group(stage.parentCutPipeline, [tree, epochs, cut]));
    membership.dispatchWorkgroups(1);
    membership.end();
    for (const [index, depthValue] of [0.75, 0.75, 0.75, 0, 0.75, 0, 0, 0].entries()) {
      if (index === 4) {
        command.copyBufferToBuffer(tallerParent, 0, tree, 22 * 4, 4);
      }
      command
        .beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: depth.view,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
            depthClearValue: depthValue,
          },
        })
        .end();
      const pass = stage.begin(command, depth);
      const post = index % 2 === 1;
      const pipeline = stage.parentCandidatePipeline(post);
      pass.setPipeline(pipeline);
      const bindings = [stage.pyramidView, tree, placement, matrix, view, epochs, cut, queue];
      pass.setBindGroup(0, group(pipeline, bindings));
      if (post) {
        pass.dispatchWorkgroupsIndirect(indirect, 0);
      } else {
        pass.dispatchWorkgroups(pageCount);
        pass.setPipeline(stage.finishRecoveryQueuePipeline);
        pass.setBindGroup(0, finishGroup);
        pass.dispatchWorkgroups(1);
      }
      pass.end();
      command.copyBufferToBuffer(tree, 0, snapshots, index * stride, rows.byteLength);
      command.copyBufferToBuffer(queue, 8, snapshots, index * stride + rows.byteLength, 8);
      command.copyBufferToBuffer(indirect, 0, snapshots, index * stride + rows.byteLength + 8, 12);
    }
    device.queue.submit([command.finish()]);
    await snapshots.mapAsync(GPUMapMode.READ);
    const copy = snapshots.getMappedRange().slice(0);
    snapshots.unmap();
    const samples = new Float32Array(copy);
    const counters = new Uint32Array(copy);
    for (let i = 0; i < 8; i++) {
      const offset = (i * stride) / 4;
      const counts = offset + rows.length;
      const jobs = i < 6 ? 1 : 0;
      if (
        counters[counts] !== Number(i < 4) ||
        counters[counts + 1] !== Number(i === 4 || i === 5) ||
        counters[counts + 2] !== jobs ||
        counters[counts + 3] !== jobs ||
        counters[counts + 4] !== 1 ||
        samples[offset + 3] !== (i < 3 ? 7 : i === 4 ? -1 : 1) ||
        samples[offset + 19] !== (i < 3 ? -1 : 1) ||
        samples[offset + 11] !== 7 ||
        samples[offset + 27] !== 1
      ) {
        throw Error('Incorrect child expansion or inactive parent at occlusion step ' + i);
      }
    }
    return observed;
  } finally {
    for (const gpu of owned) {
      gpu.destroy();
    }
  }
}
