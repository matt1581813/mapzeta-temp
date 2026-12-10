import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FrameGraph } from '../../../src/render/pipeline/frameGraph/FrameGraph.js';
import { FrameGraphExecutor } from '../../../src/render/pipeline/frameGraph/FrameGraphExecutor.js';
import type { FrameGraphStage } from '../../../src/render/pipeline/frameGraph/FrameGraphExecutor.js';
import type { GraphDepthStencilAttachment } from '../../../src/render/pipeline/frameGraph/FrameGraphTypes.js';
import { DrawBindingCompiler } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { IndexedBundlePass } from '../../../src/render/gpu/IndexedRenderBundleCache.js';
import { ComputeSubmissionProbe } from '../shared/ComputeSubmissionProbe.js';

interface Step {
  readonly label: string;
  readonly descriptor: GPURenderPassDescriptor;
  readonly readColor?: boolean;
  readonly readDepth: boolean;
  readonly draw?: (pass: GPURenderPassEncoder) => void;
}
interface Readback {
  readonly label: string;
  readonly colors: number[][];
  readonly depths: number[];
}

/**
 * @private Fail an actual native/semantic contract rather than substituting successful pixel data.
 */
function _assert(value: unknown, message: string): void {
  if (!value) {
    throw new Error(message);
  }
}

/** Exercise original12/17/51–53 through actual prepared pass owners and production FrameGraph/cache/transaction.
 * @returns Native dynamic-state pixels/FP32 depth,explicit clear/load/discard stages,pass/submit counts and final resource ledgers.
 * @throws Shader/native validation,pixel/depth/ordering/cache/lifetime failure,without treating discarded content as defined.
 */
export async function runPassStateContract() {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(4, 2),
    { width: 4, height: 2, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  const modules: ShaderModuleHandle[] = [];
  const pipelines: PipelineHandle<GPURenderPipeline>[] = [];
  const textures: GPUTexture[] = [];
  const buffers: GPUBuffer[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  let compiler: DrawBindingCompiler | undefined;
  let bindings: Awaited<ReturnType<DrawBindingCompiler['prepare']>> | undefined;
  try {
    const color = backend.createTextureResource({
      size: [4, 2],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    textures.push(color);
    const depth = backend.createTextureResource({
      size: [4, 2],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    textures.push(depth);
    const stencil = backend.createTextureResource({
      size: [4, 2],
      format: 'depth24plus-stencil8',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    textures.push(stencil);
    const colorView = backend.createTextureView(color);
    const depthView = backend.createTextureView(depth);
    const stencilView = backend.createTextureView(stencil);
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.pipelineLayouts.getOrCreate([empty, empty, empty, empty]);
    compiler = await DrawBindingCompiler.create(backend, {
      groups: Array.from({ length: 4 }, () => ({ layout: empty, bindings: [] })),
    });
    bindings = await compiler.prepare({});
    for (const [id, stage, code, entry] of [
      [
        'vertex',
        'vertex',
        '@vertex fn vertexMain(@location(0) xy:vec2f)->@builtin(position) vec4f{return vec4f(xy,.25,1);}',
        'vertexMain',
      ],
      [
        'fragment',
        'fragment',
        '@fragment fn fragmentMain()->@location(0) vec4f{return vec4f(1);}',
        'fragmentMain',
      ],
    ] as const) {
      modules.push(
        await backend.shaderCompiler.acquireModule({
          source: await createShaderSource({
            id: 'passStateContract.' + id,
            stage,
            code,
            entryPoints: [entry],
          }),
        })
      );
    }
    /**
     * @private Prepare each real native depth/stencil variant once;all later state changes use only native pass methods.
     */
    async function _pipeline(depthStencil: GPUDepthStencilState): Promise<GPURenderPipeline> {
      const handle = await backend.pipelineCompiler.acquireRender({
        layout,
        vertex: {
          module: modules[0],
          entryPoint: 'vertexMain',
          buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
        },
        fragment: {
          module: modules[1],
          entryPoint: 'fragmentMain',
          targets: [
            {
              format: 'rgba8unorm',
              blend: {
                color: { operation: 'add', srcFactor: 'constant', dstFactor: 'one-minus-constant' },
                alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'zero' },
              },
            },
          ],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil,
      });
      pipelines.push(handle);
      return handle.pipeline!;
    }
    const stencilFace: GPUStencilFaceState = {
      compare: 'equal',
      failOp: 'keep',
      depthFailOp: 'keep',
      passOp: 'keep',
    };
    const stencilPipeline = await _pipeline({
      format: 'depth24plus-stencil8',
      depthWriteEnabled: false,
      depthCompare: 'always',
      stencilFront: stencilFace,
      stencilBack: stencilFace,
      stencilReadMask: 255,
      stencilWriteMask: 0,
    });
    const depthPipeline = await _pipeline({
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'always',
    });
    const readonlyPipeline = await _pipeline({
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'always',
    });
    const positions = backend.createBufferResource({
      size: 24,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    buffers.push(positions);
    device.queue.writeBuffer(positions, 0, new Float32Array([-1, -1, 3, -1, -1, 3]));
    const indices = backend.createBufferResource({
      size: 8,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    buffers.push(indices);
    device.queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 0]));
    const draw: IndexedDraw = {
      pipeline: stencilPipeline,
      bindings,
      positions,
      indices,
      indexFormat: 'uint16',
      indexCount: 3,
    };
    const drawKeys = Object.keys(draw);
    const cache = backend.renderBundles;
    const stencilCompatibility: IndexedBundlePass = {
      colorFormats: ['rgba8unorm'],
      depthStencilFormat: 'depth24plus-stencil8',
      sampleCount: 1,
      depthReadOnly: false,
      stencilReadOnly: false,
    };
    const depthCompatibility: IndexedBundlePass = {
      ...stencilCompatibility,
      depthStencilFormat: 'depth32float',
    };
    const readonlyCompatibility: IndexedBundlePass = { ...depthCompatibility, depthReadOnly: true };
    const red = { r: 1, g: 0, b: 0, a: 1 };
    const green = { r: 0, g: 1, b: 0, a: 1 };
    const blue = { r: 0, g: 0, b: 1, a: 1 };
    const black = { r: 0, g: 0, b: 0, a: 1 };

    /**
     * @private Prepare an explicit one-color/one-depth dictionary,with omitted aspects retaining native load semantics.
     */
    function _descriptor(
      label: string,
      value: GPUColorDict | undefined,
      depthValue: number | undefined,
      colorStore: GPUStoreOp = 'store',
      depthStore: GPUStoreOp = 'store',
      readOnly = false
    ): GPURenderPassDescriptor {
      return {
        label,
        colorAttachments: [
          value === undefined
            ? { view: colorView, loadOp: 'load', storeOp: colorStore }
            : { view: colorView, loadOp: 'clear', storeOp: colorStore, clearValue: value },
        ],
        depthStencilAttachment: readOnly
          ? { view: depthView, depthReadOnly: true }
          : {
              view: depthView,
              depthLoadOp: depthValue === undefined ? 'load' : 'clear',
              depthStoreOp: depthStore,
              ...(depthValue === undefined ? {} : { depthClearValue: depthValue }),
            },
      };
    }

    /**
     * @private Encode each consumer-owned cache group on the same native pass;dynamic state never becomes a bundle snapshot or string identity.
     */
    function _cached(pass: GPURenderPassEncoder, compatibility: IndexedBundlePass): void {
      cache.beginPass(compatibility);
      try {
        cache.add(draw);
        cache.execute(pass);
      } finally {
        cache.endPass();
      }
    }

    /**
     * @private Compile actual stage hazards once,then execute and read every defined stage in one original Scene submission.
     */
    async function _sequence(name: string, steps: readonly Step[]) {
      const readback = backend.createBufferResource({
        size: steps.length * 1024,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const graph = new FrameGraph();
      const colorResource = graph.addResource({
        id: name + '.color',
        resourceType: 'texture',
        lifetime: 'persistent',
      });
      const depthResource = graph.addResource({
        id: name + '.depth',
        resourceType: 'texture',
        lifetime: 'persistent',
      });
      const stencilResource = graph.addResource({
        id: name + '.stencil',
        resourceType: 'texture',
        lifetime: 'persistent',
      });
      const output = graph.addResource({
        id: name + '.readback',
        resourceType: 'buffer',
        lifetime: 'imported',
      });
      const stages: FrameGraphStage<void>[] = [];
      const order: string[] = [];
      let nativePasses = 0;
      for (let index = 0; index < steps.length; index++) {
        const step = steps[index]!;
        const attachment = Array.from(step.descriptor.colorAttachments)[0]!;
        const ds = step.descriptor.depthStencilAttachment!;
        const logical: {
          -readonly [K in keyof GraphDepthStencilAttachment]: GraphDepthStencilAttachment[K];
        } = { resource: ds.view === stencilView ? stencilResource : depthResource };
        if (ds.depthLoadOp !== undefined) {
          logical.depthLoadOp = ds.depthLoadOp;
        }
        if (ds.depthStoreOp !== undefined) {
          logical.depthStoreOp = ds.depthStoreOp;
        }
        if (ds.depthReadOnly !== undefined) {
          logical.depthReadOnly = ds.depthReadOnly;
        }
        if (ds.stencilLoadOp !== undefined) {
          logical.stencilLoadOp = ds.stencilLoadOp;
        }
        if (ds.stencilStoreOp !== undefined) {
          logical.stencilStoreOp = ds.stencilStoreOp;
        }
        if (ds.stencilReadOnly !== undefined) {
          logical.stencilReadOnly = ds.stencilReadOnly;
        }
        const render = graph.addPass({
          name: step.label,
          attachments: {
            colors: [{ resource: colorResource, loadOp: attachment.loadOp, storeOp: attachment.storeOp }],
            depthStencil: logical,
          },
        });
        stages.push({
          pass: render,
          /** Native pass execution,not a duplicate clear-absorption optimizer. */ encode(encoder) {
            const pass = encoder.beginRenderPass(step.descriptor);
            nativePasses++;
            order.push(pass.label);
            step.draw?.(pass);
            pass.end();
          },
        });
        const reads = [];
        if (step.readColor !== false) {
          reads.push(colorResource);
        }
        if (step.readDepth) {
          reads.push(depthResource);
        }
        const read = graph.addPass({
          name: step.label + '.read',
          type: 'readback',
          reads,
          writes: [output],
          dependsOn: [render],
          requiresSubmissionCommit: true,
        });
        stages.push({
          pass: read,
          /** Copy only defined stored aspects before a later pass overwrites them;discarded content is not an oracle. */ encode(
            encoder
          ) {
            if (step.readColor !== false) {
              encoder.copyTextureToBuffer(
                { texture: color },
                { buffer: readback, offset: index * 1024, bytesPerRow: 256 },
                [4, 2]
              );
            }
            if (step.readDepth) {
              encoder.copyTextureToBuffer(
                { texture: depth, aspect: 'depth-only' },
                { buffer: readback, offset: index * 1024 + 512, bytesPerRow: 256 },
                [4, 2]
              );
            }
          },
        });
      }
      const executor = new FrameGraphExecutor(graph.compile(), stages);
      const before = backend.frameSubmissionSerial;
      const probe = new ComputeSubmissionProbe(backend);
      let scopeOpen = true;
      device.pushErrorScope('validation');
      backend.setFrameEffect({
        surface: undefined,
        /** No separate producer or frame driver. */ beginFrame() {},
        /** Execute on the current original encoder after its ordinary presentation surface. */ encode(
          encoder
        ) {
          executor.encode(encoder, undefined);
        },
        /** The explicit stages hold no temporal state. */ endFrame() {},
      });
      try {
        await new Promise<number>((resolve) => requestAnimationFrame(resolve));
        backend.draw();
        const validation = await device.popErrorScope();
        scopeOpen = false;
        _assert(validation === null, validation?.message ?? '');
        _assert(
          backend.frameSubmissionSerial === before + 1,
          'Explicit pass sequence did not use one original Scene submit'
        );
        await readback.mapAsync(GPUMapMode.READ);
        const pixels: Readback[] = [];
        try {
          const bytes = new Uint8Array(readback.getMappedRange());
          const view = new DataView(bytes.buffer);
          for (let index = 0; index < steps.length; index++) {
            const colors: number[][] = [];
            const depths: number[] = [];
            for (let y = 0; y < 2; y++) {
              for (let x = 0; x < 4; x++) {
                const offset = index * 1024 + y * 256 + x * 4;
                if (steps[index]!.readColor !== false) {
                  colors.push(Array.from(bytes.subarray(offset, offset + 4)));
                }
                if (steps[index]!.readDepth) {
                  depths.push(view.getFloat32(offset + 512, true));
                }
              }
            }
            pixels.push({ label: steps[index]!.label, colors, depths });
          }
        } finally {
          readback.unmap();
        }
        return {
          name,
          order,
          pixels,
          submissions: backend.frameSubmissionSerial - before,
          physicalTestPasses: nativePasses,
          observation: probe.snapshot,
        };
      } finally {
        probe.stop();
        backend.setFrameEffect(undefined);
        if (scopeOpen) {
          const validation = await device.popErrorScope();
          if (validation !== null) {
            errors.push(validation.message);
          }
        }
        backend.releaseBufferResource(readback);
      }
    }

    let dynamicCache: { records: number; hits: number; executed: number } | undefined;
    const dynamic = await _sequence('dynamic-state', [
      {
        label: 'same-pass-dynamic-groups',
        descriptor: {
          label: 'same-pass-dynamic-groups',
          colorAttachments: [{ view: colorView, loadOp: 'clear', storeOp: 'store', clearValue: black }],
          depthStencilAttachment: {
            view: stencilView,
            depthLoadOp: 'clear',
            depthClearValue: 0,
            depthStoreOp: 'store',
            stencilLoadOp: 'clear',
            stencilClearValue: 1,
            stencilStoreOp: 'store',
          },
        },
        readDepth: false,
        /** Apply four actual native state groups to one physical render pass and the same production-cache command. */ draw(
          pass
        ) {
          draw.pipeline = stencilPipeline;
          const before = cache.getStats();
          pass.setViewport(0, 0, 2, 2, 0.25, 0.75);
          pass.setScissorRect(0, 0, 1, 2);
          pass.setBlendConstant(red);
          pass.setStencilReference(1);
          _cached(pass, stencilCompatibility);
          pass.setViewport(2, 0, 2, 2, 0.25, 0.75);
          pass.setScissorRect(2, 0, 2, 1);
          pass.setBlendConstant(green);
          pass.setStencilReference(1);
          _cached(pass, stencilCompatibility);
          pass.setScissorRect(2, 1, 2, 1);
          pass.setBlendConstant(blue);
          pass.setStencilReference(2);
          _cached(pass, stencilCompatibility);
          pass.setViewport(0, 0, 2, 2, 0.25, 0.75);
          pass.setScissorRect(1, 0, 1, 2);
          pass.setBlendConstant({ r: 1, g: 1, b: 0, a: 1 });
          pass.setStencilReference(1);
          _cached(pass, stencilCompatibility);
          const after = cache.getStats();
          dynamicCache = {
            records: after.recordCount - before.recordCount,
            hits: after.hitCount - before.hitCount,
            executed: after.executedBundles - before.executedBundles,
          };
        },
      },
      {
        label: 'actual-viewport-depth-range',
        descriptor: _descriptor('actual-viewport-depth-range', black, 0),
        readDepth: true,
        /** Prove min/max depth rather than merely capturing the six native setter arguments. */ draw(pass) {
          draw.pipeline = depthPipeline;
          pass.setViewport(1, 0, 2, 2, 0.25, 0.75);
          pass.setScissorRect(1, 0, 2, 2);
          pass.setBlendConstant(red);
          _cached(pass, depthCompatibility);
        },
      },
    ]);
    const expected = [
      [255, 0, 0, 255],
      [255, 255, 0, 255],
      [0, 255, 0, 255],
      [0, 255, 0, 255],
      [255, 0, 0, 255],
      [255, 255, 0, 255],
      [0, 0, 0, 255],
      [0, 0, 0, 255],
    ];
    _assert(
      dynamic.pixels[0]!.colors.every((pixel, index) =>
        pixel.every((value, channel) => value === expected[index]![channel])
      ),
      'Dynamic viewport/scissor/blend/stencil native pixels differ'
    );
    _assert(
      dynamicCache!.records === 1 && dynamicCache!.hits === 3 && dynamicCache!.executed === 4,
      'Dynamic native state incorrectly changed or bypassed bundle reuse'
    );
    _assert(
      dynamic.pixels[1]!.depths.every(
        (value, index) => value === (index % 4 === 1 || index % 4 === 2 ? 0.375 : 0)
      ),
      'Native min/max depth range was ignored'
    );
    _assert(
      Object.keys(draw).join('|') === drawKeys.join('|'),
      'Cache decorated the command with hidden dynamic/admission state'
    );

    const discardColor = await _sequence('discard-color', [
      {
        label: 'discarded-color-pass',
        descriptor: _descriptor('discarded-color-pass', red, 0.75, 'discard'),
        readColor: false,
        readDepth: true,
      },
      {
        label: 'later-color-clear-store',
        descriptor: _descriptor('later-color-clear-store', blue, undefined),
        readDepth: true,
      },
    ]);
    _assert(
      discardColor.pixels[1]!.colors.every((pixel) => pixel.every((v, i) => v === [0, 0, 255, 255][i])),
      'Clear was lost behind discarded color'
    );
    _assert(
      discardColor.pixels[1]!.depths.every((value) => value === 0.75),
      'Color-only clear changed loaded depth'
    );
    const discardDepth = await _sequence('discard-depth', [
      {
        label: 'discarded-depth-pass',
        descriptor: _descriptor('discarded-depth-pass', green, 0.75, 'store', 'discard'),
        readDepth: false,
      },
      {
        label: 'later-depth-clear-store',
        descriptor: _descriptor('later-depth-clear-store', undefined, 0.5),
        readDepth: true,
      },
    ]);
    _assert(
      discardDepth.pixels[1]!.colors.every((pixel) => pixel.every((v, i) => v === [0, 255, 0, 255][i])) &&
        discardDepth.pixels[1]!.depths.every((value) => value === 0.5),
      'Clear was lost behind discarded depth or replaced a loaded color'
    );
    const omitted = await _sequence('omitted-aspects', [
      {
        label: 'seed-both-aspects',
        descriptor: _descriptor('seed-both-aspects', red, 0.75),
        readDepth: true,
      },
      {
        label: 'clear-depth-load-color',
        descriptor: _descriptor('clear-depth-load-color', undefined, 0.5),
        readDepth: true,
      },
      {
        label: 'clear-color-load-depth',
        descriptor: _descriptor('clear-color-load-depth', blue, undefined),
        readDepth: true,
      },
    ]);
    _assert(
      omitted.pixels[1]!.colors.every((pixel) => pixel.every((v, i) => v === [255, 0, 0, 255][i])) &&
        omitted.pixels[1]!.depths.every((value) => value === 0.5),
      'Omitted color-clear changed retained color'
    );
    _assert(
      omitted.pixels[2]!.colors.every((pixel) => pixel.every((v, i) => v === [0, 0, 255, 255][i])) &&
        omitted.pixels[2]!.depths.every((value) => value === 0.5),
      'Omitted depth-clear changed retained depth'
    );
    const afterWork = await _sequence('after-work', [
      {
        label: 'actual-draw-before-clear',
        descriptor: _descriptor('actual-draw-before-clear', black, 0),
        readDepth: true,
        /** Actual geometry precedes the clear whose ordering is under test. */ draw(pass) {
          draw.pipeline = depthPipeline;
          pass.setBlendConstant(green);
          _cached(pass, depthCompatibility);
        },
      },
      {
        label: 'clear-after-queued-geometry',
        descriptor: _descriptor('clear-after-queued-geometry', blue, undefined),
        readDepth: true,
      },
    ]);
    _assert(
      afterWork.pixels[0]!.colors.every((pixel) => pixel.every((v, i) => v === [0, 255, 0, 255][i])) &&
        afterWork.pixels[1]!.colors.every((pixel) => pixel.every((v, i) => v === [0, 0, 255, 255][i])),
      'Clear was moved ahead of actual geometry work'
    );
    _assert(
      afterWork.pixels.every((row) => row.depths.every((value) => value === 0.25)),
      'Later color clear changed the actual geometry depth'
    );
    const readOnly = await _sequence('readonly-custom-target', [
      {
        label: 'seed-custom-target',
        descriptor: _descriptor('seed-custom-target', black, 0.75),
        readDepth: true,
      },
      {
        label: 'readonly-depth-work',
        descriptor: _descriptor('readonly-depth-work', undefined, undefined, 'store', 'store', true),
        readDepth: true,
        /** Depth is a true readonly attachment;the actual pipeline also disables depth writes. */ draw(
          pass
        ) {
          draw.pipeline = readonlyPipeline;
          pass.setBlendConstant(red);
          _cached(pass, readonlyCompatibility);
        },
      },
      {
        label: 'independent-clear-after-readonly',
        descriptor: _descriptor('independent-clear-after-readonly', blue, undefined),
        readDepth: true,
      },
    ]);
    _assert(
      readOnly.pixels[1]!.colors.every((pixel) => pixel.every((v, i) => v === [255, 0, 0, 255][i])) &&
        readOnly.pixels[1]!.depths.every((value) => value === 0.75),
      'Readonly work modified depth or failed to draw'
    );
    _assert(
      readOnly.pixels[2]!.colors.every((pixel) => pixel.every((v, i) => v === [0, 0, 255, 255][i])) &&
        readOnly.pixels[2]!.depths.every((value) => value === 0.75),
      'Custom target/read-only pass absorbed a later clear'
    );
    compiler.release(bindings);
    bindings = undefined;
    for (const buffer of buffers) {
      backend.releaseBufferResource(buffer);
    }
    buffers.length = 0;
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    textures.length = 0;
    const remaining = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
      cacheEntries: cache.getStats().size,
    };
    _assert(
      Object.values(remaining).every((value) => value === 0),
      'Prepared pass state probe retained native resource ownership'
    );
    _assert(errors.length === 0, errors.join('\n'));
    return {
      adapter: { vendor: backend.adapterInfo.vendor, architecture: backend.adapterInfo.architecture },
      originalIndices: [12, 17, 51, 52, 53],
      dynamic,
      dynamicCache,
      discardColor,
      discardDepth,
      omitted,
      afterWork,
      readOnly,
      submissions: backend.frameSubmissionSerial,
      remaining,
      errors,
    };
  } finally {
    backend.setFrameEffect(undefined);
    if (bindings !== undefined) {
      compiler?.release(bindings);
    }
    compiler?.destroy();
    for (const buffer of buffers) {
      backend.releaseBufferResource(buffer);
    }
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    for (const handle of pipelines) {
      backend.pipelineCompiler.release(handle);
    }
    for (const module of modules) {
      backend.shaderCompiler.release(module);
    }
    backend.destroy();
  }
}
