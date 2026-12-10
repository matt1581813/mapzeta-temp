import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { scenePassDefinitions } from '../../../src/render/pipeline/scenePassDefinitions.js';
import { ComputeSubmissionProbe } from '../shared/ComputeSubmissionProbe.js';

/** Read a real FP32 center texel after the actual submitted copy;failed submissions retain the previous copied bytes.
 * @param buffer Existing MAP_READ destination,unmapped before this operation.
 * @param width Actual copy extent width.
 * @param height Actual copy extent height.
 * @returns Four native float channels,without color conversion or a CPU rendering substitute.
 * @throws Native map/read failure;the real mapping is always released.
 */
async function _pixel(buffer: GPUBuffer, width: number, height: number): Promise<number[]> {
  await buffer.mapAsync(GPUMapMode.READ);
  try {
    const data = new DataView(buffer.getMappedRange());
    const offset = Math.floor(height / 2) * 256 + Math.floor(width / 2) * 16;
    return [
      data.getFloat32(offset, true),
      data.getFloat32(offset + 4, true),
      data.getFloat32(offset + 8, true),
      data.getFloat32(offset + 12, true),
    ];
  } finally {
    buffer.unmap();
  }
}

/** Verify actual Backend surface content and attachment restoration through its ordinary draw transaction.
 * @returns Eight real-rAF attempts with FP32 pixels/native call identities,failed replacement facts and final ledgers.
 * @throws Native/preparation/encoding errors except the explicitly injected submit and view failures,which are retained.
 */
export async function runSurfaceContentContract() {
  const background: GPUColorDict = { r: 0.25, g: 0.5, b: 0.75, a: 1 };
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(4, 4),
    { width: 4, height: 4, clearColor: [0.25, 0.5, 0.75, 1] },
    background
  );
  const device = backend.device;
  const target = new SceneColorTarget(backend);
  const depthOwner = {};
  const errors: string[] = [];
  const frames: unknown[] = [];
  device.addEventListener(
    'uncapturederror',
    /** Retain actual asynchronous native failures. */ (event) => errors.push(event.error.message)
  );
  device.pushErrorScope('validation');
  let scopeOpen = true;
  const readback = backend.createBufferResource({
    size: 1024,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  let group: GPUBindGroup | undefined;
  let changeAfterSurface = false;
  // Success reads zero ledgers before returning;finally owns this same resource on errors.
  // The actual Backend rejects double retirement,so transfer that ownership once at cleanup.
  let readbackOwned = true;
  try {
    const source = target.prepare({ width: 4, height: 4, format: 'rgba32float' });
    target.publish(source);
    backend.prepareIndexedDepth(depthOwner);
    // This independent native consumer only copies/blits the actual Backend-produced color.
    // It does not replace the production clear pass or claim HDR/display-algorithm coverage.
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      ],
    });
    const module = device.createShaderModule({
      code: `
@group(0) @binding(0) var source:texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f { let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1); }
@fragment fn fs(@builtin(position) p:vec4f)->@location(0) vec4f { return textureLoad(source,vec2i(p.xy),0); }`,
    });
    const pipeline = await device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: backend.format }] },
    });
    group = await backend.createBindGroup({ layout, entries: [{ binding: 0, resource: source.view }] });
    backend.setFrameEffect({
      /** Borrow only the complete published color owner. */ get surface() {
        return target.snapshot;
      },
      surfaceClear: background,
      /** The real Backend begins/clears the surface itself. */ beginFrame() {},
      /** Observe its actual pixels and blit them to the real current canvas in the same encoder. */ encode(
        encoder,
        _inputs,
        presentation
      ) {
        if (changeAfterSurface) {
          changeAfterSurface = false;
          Object.assign(background, { r: 0.75, g: 0.125, b: 0.5, a: 0.5 });
        }
        const current = target.snapshot!;
        encoder.copyTextureToBuffer({ texture: current.texture }, { buffer: readback, bytesPerRow: 256 }, [
          current.width,
          current.height,
        ]);
        const pass = encoder.beginRenderPass({
          label: 'Surface contract native reference blit',
          colorAttachments: [{ view: presentation, loadOp: 'clear', storeOp: 'store' }],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group!);
        pass.draw(3);
        pass.end();
      },
      /** This pixel consumer has no private history or second submission. */ endFrame() {},
    });

    /** Capture one actual rAF draw,using native readback and the exact attachment dictionary seen by WebGPU.
     * @param name Fixed scenario name.
     * @param rejected Explicit queue-boundary fault.
     * @param read Whether the source remains installed.
     * @returns Native evidence appended to this fixture's finite frame list;no timer or synthetic frame is generated.
     * @throws Unexpected native map/setup error;the original encoder and observer ownership are restored.
     */
    async function _frame(name: string, rejected = false, read = true) {
      const before = backend.frameSubmissionSerial;
      const probe = new ComputeSubmissionProbe(backend, rejected);
      const create = device.createCommandEncoder;
      const surface: unknown[] = [];
      /** Inspect the actual native surface arguments without retaining or changing the reusable descriptor. */
      device.createCommandEncoder = function (this: GPUDevice, descriptor?: GPUCommandEncoderDescriptor) {
        const encoder = create.call(this, descriptor);
        const begin = encoder.beginRenderPass;
        /** Copy only observed scalar facts before the real native begin. */ encoder.beginRenderPass =
          function (this: GPUCommandEncoder, descriptor: GPURenderPassDescriptor) {
            if (descriptor.label === scenePassDefinitions.forwardOpaque.label) {
              const colors = Array.from(descriptor.colorAttachments);
              const color = colors[0]!;
              const clear = color.clearValue as GPUColorDict;
              const depth = descriptor.depthStencilAttachment;
              surface.push({
                colors: colors.length,
                currentSource: color.view === target.snapshot?.view,
                clear: [clear.r, clear.g, clear.b, clear.a],
                load: color.loadOp,
                store: color.storeOp,
                depth:
                  depth === undefined
                    ? null
                    : { clear: depth.depthClearValue, load: depth.depthLoadOp, store: depth.depthStoreOp },
              });
            }
            return begin.call(this, descriptor);
          };
        return encoder;
      };
      let failure: string | undefined;
      try {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            try {
              backend.draw();
            } catch (error) {
              failure = String(error);
            }
            resolve();
          })
        );
        const pixel = read ? await _pixel(readback, backend.width, backend.height) : undefined;
        frames.push({
          name,
          before,
          after: backend.frameSubmissionSerial,
          active: backend.frameActive,
          failure,
          pixel,
          surface,
          observation: probe.snapshot,
        });
      } finally {
        device.createCommandEncoder = create;
        probe.stop();
      }
    }

    await _frame('initial');
    changeAfterSurface = true;
    await _frame('capturedClearBeforeMutation');
    await _frame('changed');
    Object.assign(background, { r: -0.5, g: 2, b: 0.25, a: 0.75 });
    await _frame('rejected', true);
    await _frame('retry');
    const current = target.snapshot!;
    const beforeFailure = { textures: backend.textureCount, registry: backend.resources.resourceCount };
    const view = backend.createTextureView;
    let replacementError: string | undefined;
    /** Exercise an actual native view-creation failure at the color owner's preparation boundary. */
    backend.createTextureView = () => {
      throw new Error('intentional surface replacement view failure');
    };
    try {
      target.prepare({ width: 8, height: 4, format: 'rgba32float' });
    } catch (error) {
      replacementError = String(error);
    } finally {
      backend.createTextureView = view;
    }
    const replacement = {
      failure: replacementError,
      currentPreserved: target.snapshot === current,
      pending: target.prepared !== undefined,
      before: beforeFailure,
      after: { textures: backend.textureCount, registry: backend.resources.resourceCount },
    };
    await _frame('replacementFailureRestored');
    const color = target.prepare({ width: 8, height: 4, format: 'rgba32float' });
    const binding = await backend.createBindGroup({
      layout,
      entries: [{ binding: 0, resource: color.view }],
    });
    const resize = backend.prepareResize(8, 4);
    target.publish(color);
    backend.publishResize(resize);
    group = binding;
    await _frame('resized');
    backend.setFrameEffect(undefined);
    backend.releaseIndexedDepth(depthOwner);
    target.destroy();
    Object.assign(background, { r: 0.125, g: 0.25, b: 0.5, a: 1 });
    await _frame('presentation', false, false);
    backend.releaseBufferResource(readback);
    readbackOwned = false;
    const validation = await device.popErrorScope();
    scopeOpen = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      frames,
      replacement,
      submissions: backend.frameSubmissionSerial,
      remaining: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
      },
      errors,
    };
  } finally {
    backend.setFrameEffect(undefined);
    if (backend.frameActive) {
      backend.abortFrame();
    }
    target.destroy();
    backend.releaseIndexedDepth(depthOwner);
    if (readbackOwned) {
      backend.releaseBufferResource(readback);
    }
    if (scopeOpen) {
      await device.popErrorScope();
    }
    backend.destroy();
  }
}
