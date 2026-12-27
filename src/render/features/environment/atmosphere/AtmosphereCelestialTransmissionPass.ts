// Original independent Sun/Moon atmospheric transmission, paired in one physical pass (Cesium, Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../gpu/SceneColorTarget.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { CelestialLayers } from '../celestial/CelestialTargets.js';
import type { AtmosphereViewRenderer, AtmosphereViewFrame } from './AtmosphereViewRenderer.js';
import type { CapturedAtmosphereView } from './AtmosphereView.js';
import { vectorMembers } from './AtmosphereUniformValues.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../gpu/uniforms/createPreparedUniformWriter.js';
import type { UniformPageSet, UniformPageSlot } from '../../../gpu/UniformPageSet.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import { withAtmosphereViewGeometry } from './AtmosphereShaderSource.js';
import transmission from './shaders/celestialTransmission.wgsl';

export interface CelestialTransmissionOptions {
  readonly backend: WebGPUBackend;
  readonly view: AtmosphereViewRenderer;
  readonly bodies: Pick<CelestialLayers, 'sun' | 'moon'>;
  readonly signal?: AbortSignal;
}
type BorrowedAttachment = Omit<GPURenderPassColorAttachment, 'view'> & { view: GPUTextureView | undefined };
/** One prepared MRT consumer plus two size-owned FP16 outputs; view/medium and raw layers remain borrowed until this consumer retires. */
export class AtmosphereCelestialTransmissionPass implements CelestialLayers {
  readonly layout = 3;
  private readonly _backend: WebGPUBackend;
  private readonly _generation: number;
  private _state: 'unprepared' | 'ready' | 'destroyed' = 'unprepared';
  private _pending: Promise<void> | undefined;
  private readonly _modules: ShaderModuleHandle[] = [];
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _material: BindGroupRecord | undefined;
  private _empty: GPUBindGroup | undefined;
  private _pages: UniformPageSet | undefined;
  private _slot: UniformPageSlot | undefined;
  private _writer: PreparedUniformWriter | undefined;
  private _write: (() => boolean) | undefined;
  private _blank: GPUTexture | undefined;
  private _sunOwner: SceneColorTarget | undefined;
  private _moonOwner: SceneColorTarget | undefined;
  private readonly _offsets = new Uint32Array(1);
  private _capture: CapturedAtmosphereView | undefined;
  private _zeroKnown = false;
  private _encodedZero: boolean | undefined;
  private readonly _attachments: [BorrowedAttachment, BorrowedAttachment] = [
    { view: undefined, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
    { view: undefined, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
  ];
  private readonly _pass: GPURenderPassDescriptor;
  /**
   * @param options Existing same-Scene Backend, retained View and at least one actual raw body target; construction performs no native work.
   */
  constructor(private readonly _options: CelestialTransmissionOptions) {
    this._backend = _options.backend;
    this._generation = _options.backend.deviceGeneration;
    this._pass = {
      label: 'Sun and Moon atmospheric transmission',
      colorAttachments: this._attachments as GPURenderPassColorAttachment[],
    };
  }
  /**
   * @returns Same complete preparation Promise; no repeated pipeline/target creation.
   * @throws Synchronously after retirement; actual async/native failures reject and release partial ownership.
   */
  prepare(): Promise<void> {
    this._check();
    this._pending ??= this._prepare().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._pending;
  }
  /**
   * @returns Borrowed complete solar output after prepare, until this same environment record retires.
   */
  get sun(): SceneColorSnapshot {
    return this._sunOwner!.snapshot!;
  }
  /**
   * @returns Independent complete lunar output, with original raw alpha and storage scale.
   */
  get moon(): SceneColorSnapshot {
    return this._moonOwner!.snapshot!;
  }
  /**
   * @returns Whether native failed/cancelled/explicit retirement has revoked this consumer.
   */
  get destroyed(): boolean {
    return this._state === 'destroyed';
  }
  /** Encode RGB transmission from the actual current view, preserving each body's FP16 alpha.
   * @param encoder Backend's sole active Scene encoder, after actual raw body drawing.
   * @param frame Synchronous view loan from this retained View, never a temporal snapshot.
   * @param empty Enclosing raw target owner proves both layers transparent black after this frame's completed body step.
   * @returns No value; one physical MRT pass and no resource/group/view allocation, extra submit or wait.
   * @throws Original not-prepared/destroyed state or actual native encoding failure; all output-view borrows are dropped.
   */
  encode(
    encoder: GPUCommandEncoder,
    frame: AtmosphereViewFrame,
    empty = false,
    timestampWrites?: GPURenderPassTimestampWrites,
    scissorRect?: readonly [number, number, number, number]
  ): boolean {
    if (this._state !== 'ready') {
      throw new Error(
        this._state === 'destroyed'
          ? 'Atmosphere transmission is destroyed or stale.'
          : 'Atmosphere transmission is not prepared.'
      );
    }
    // T*zero with original zero alpha is exactly zero. Only accepted output clears authorize skipping another native pass; a discarded clear/draw never changes this knowledge.
    if (empty && this._zeroKnown) {
      return false;
    }
    this._attachments[0].view = this.sun.view;
    this._attachments[1].view = this.moon.view;
    const passDesc = this._pass as { timestampWrites?: GPURenderPassTimestampWrites | undefined };
    try {
      if (empty) {
        passDesc.timestampWrites = timestampWrites;
        try {
          encoder.beginRenderPass(this._pass).end();
        } finally {
          passDesc.timestampWrites = undefined;
        }
        this._encodedZero = true;
        return true;
      }
      if (this._capture !== frame.view) {
        this._writer!.write();
        this._write!();
        this._capture = frame.view;
      } else {
        this._pages!.markUsed(this._slot!);
      }
      passDesc.timestampWrites = timestampWrites;
      let pass: GPURenderPassEncoder;
      try {
        pass = encoder.beginRenderPass(this._pass);
      } finally {
        passDesc.timestampWrites = undefined;
      }
      try {
        if (scissorRect !== undefined && scissorRect[2] > 0 && scissorRect[3] > 0) {
          pass.setScissorRect(scissorRect[0], scissorRect[1], scissorRect[2], scissorRect[3]);
        }
        pass.setPipeline(this._pipeline!.pipeline!);
        pass.setBindGroup(0, this._empty!);
        pass.setBindGroup(1, this._slot!.bindGroup!, this._offsets);
        pass.setBindGroup(2, this._material!.bindGroup!);
        pass.setBindGroup(3, this._empty!);
        pass.draw(3);
      } finally {
        pass.end();
      }
      this._encodedZero = false;
      return true;
    } finally {
      this._attachments[0].view = undefined;
      this._attachments[1].view = undefined;
    }
  }
  /**
   * @param accepted Original Scene transaction's actual queue acceptance.
   * @returns No value; only a completed accepted clear certifies both output textures as zero.
   */
  endFrame(accepted: boolean): void {
    if (accepted && this._encodedZero !== undefined) {
      this._zeroKnown = this._encodedZero;
    }
    this._encodedZero = undefined;
  }
  /** Retire consumers before native output parents; repeatable cleanup also handles an awaited native result arriving after cancellation.
   * @returns No value; raw layers and the enclosing View's actual medium lease stay with their original owners.
   */
  destroy(): void {
    this._state = 'destroyed';
    this._attachments[0].view = undefined;
    this._attachments[1].view = undefined;
    if (this._material !== undefined) {
      const group = this._material;
      this._material = undefined;
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    if (this._pages !== undefined) {
      if (!this._backend.destroyed) {
        this._backend.releaseUniformPageSet(this._pages);
      }
      this._pages = undefined;
    }
    if (this._blank !== undefined) {
      if (!this._backend.destroyed) {
        this._backend.releaseTextureResource(this._blank);
      }
      this._blank = undefined;
    }
    this._sunOwner?.destroy();
    this._moonOwner?.destroy();
    this._sunOwner = undefined;
    this._moonOwner = undefined;
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
    this._capture = undefined;
  }
  /**
   * @private Compile original fixed source/material and create the complete pair only at this native preparation boundary.
   */
  private async _prepare(): Promise<void> {
    const backend = this._backend;
    const options = this._options;
    const code = withAtmosphereViewGeometry(transmission);
    for (const stage of ['vertex', 'fragment'] as const) {
      const source = await createShaderSource({
        id: 'mapzeta/atmosphere/celestialTransmission/' + stage,
        stage,
        code,
        entryPoints: [stage === 'vertex' ? 'displayVertexMain' : 'displayFragmentMain'],
      });
      this._check();
      this._modules.push(await backend.shaderCompiler.acquireModule({ source }));
      this._check();
    }
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    this._check();
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
        },
      ],
    });
    this._check();
    const material = await backend.bindGroupLayouts.getOrCreate({
      entries: [0, 1, 2].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      })),
    });
    this._check();
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, empty]);
    this._check();
    this._pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: this._modules[0], entryPoint: 'displayVertexMain' },
      fragment: {
        module: this._modules[1],
        entryPoint: 'displayFragmentMain',
        targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this._check();
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._check();
    const source = options.bodies.sun ?? options.bodies.moon!;
    this._sunOwner = new SceneColorTarget(backend);
    this._sunOwner.publish(
      this._sunOwner.prepare({ width: source.width, height: source.height, format: 'rgba16float' })
    );
    this._moonOwner = new SceneColorTarget(backend);
    this._moonOwner.publish(
      this._moonOwner.prepare({ width: source.width, height: source.height, format: 'rgba16float' })
    );
    let blank: GPUTextureView | undefined;
    if (options.bodies.sun === undefined || options.bodies.moon === undefined) {
      this._blank = backend.createTextureResource({
        label: 'Absent transmission body layer',
        size: [1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      blank = backend.createTextureView(this._blank);
    }
    this._material = await backend.bindGroups.getOrCreate({
      layout: material,
      bindings: [
        { binding: 0, resource: backend.resources.get(options.bodies.sun?.view ?? blank!) },
        { binding: 1, resource: backend.resources.get(options.view.transmittance.view) },
        { binding: 2, resource: backend.resources.get(options.bodies.moon?.view ?? blank!) },
      ],
    });
    this._check();
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: 512,
      pageSlots: 1,
      label: 'Atmosphere celestial transmission parameters',
    });
    this._slot = this._pages.allocate();
    this._offsets[0] = this._slot.offset;
    this._writer = new UniformPacker({
      members: [
        ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
        { name: 'inverseProjection', type: 'mat4x4<f32>' },
        { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
      ],
    }).createPreparedWriter(options.view.parameterValues);
    this._write = this._pages.prepareWriteAndUse(this._slot, this._writer.bytes);
    this._state = 'ready';
  }
  /**
   * @private Awaited native operations can finish after cancellation or device retirement; only actual lifetime boundaries repeat this check.
   */
  private _check(): void {
    if (
      this._state === 'destroyed' ||
      this._backend.destroyed ||
      this._backend.deviceGeneration !== this._generation
    ) {
      throw new Error('Atmosphere transmission is destroyed or stale.');
    }
    if (this._options.signal?.aborted) {
      throw new DOMException('Atmosphere transmission preparation cancelled.', 'AbortError');
    }
  }
}
