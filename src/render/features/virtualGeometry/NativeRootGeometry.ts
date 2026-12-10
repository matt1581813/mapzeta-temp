import type { NativeRootData } from '../../../shared/nanite/NativeRoot.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import code from './shaders/nativeRootInstall.wgsl';
import pageCode from './shaders/nativePageInstall.wgsl';
import decodeCode from './shaders/nativePageDecode.wgsl';
import type { NativeGeometryData } from '../../../shared/nanite/NativeGeometry.js';

/** GPU-installed, single-cluster native geometry. Owns output buffers, never a device, loop or frame submission. */
export class NativeRootGeometry {
  private _destroyed = false;
  /**
   * @private Install transfers the three registered output-buffer leases to this owner.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    readonly positions: GPUBuffer,
    readonly normals: GPUBuffer,
    readonly indices: GPUBuffer,
    readonly vertexCount: number,
    readonly indexCount: number
  ) {}

  /** Install one admitted root through the existing Scene-owned preparation submit.
   * @param backend Sole Scene GPU owner, outside an active frame.
   * @param data Resource-validated root/precision/offsets; no fallback vertices enter this path.
   * @returns GPU outputs directly usable as VERTEX/INDEX streams, ordered before later frames on the same queue.
   * @throws Actual native compilation/allocation/submission error, cleaning partial ownership.
   */
  static async create(backend: WebGPUBackend, data: NativeRootData): Promise<NativeRootGeometry> {
    return this._install(backend, data, code, 1, false);
  }
  /** Install a finite multi-cluster dependency closure with a fixed native cut.
   * @param backend Sole Scene GPU owner.
   * @param data Resource-admitted pages and resolved reference addresses.
   * @returns Ordinary GPU buffers, with only the selected native cut in the index stream.
   * @throws Actual compilation/allocation/submission error after partial cleanup.
   */
  static async createPages(backend: WebGPUBackend, data: NativeGeometryData): Promise<NativeRootGeometry> {
    return this._install(backend, data, pageCode, data.clusterCount, data.referenceCount !== 0);
  }
  /**
   * @private Shared one-shot resource installation; all arguments already admitted by their owning request/profile boundary.
   */
  private static async _install(
    backend: WebGPUBackend,
    data: NativeRootData,
    entryCode: string,
    clusterCount: number,
    references: boolean
  ): Promise<NativeRootGeometry> {
    let module: ShaderModuleHandle | undefined;
    let pipeline: PipelineHandle<GPUComputePipeline> | undefined;
    let referencePipeline: PipelineHandle<GPUComputePipeline> | undefined;
    const buffers: GPUBuffer[] = [];
    let accepted = false;
    try {
      const source = await createShaderSource({
        id: entryCode === code ? 'nativeRoot.install' : 'nativePages.install',
        stage: 'compute',
        entryPoints: references ? ['main', 'references'] : ['main'],
        code: entryCode + decodeCode,
      });
      module = await backend.shaderCompiler.acquireModule({ source });
      const group = await backend.bindGroupLayouts.getOrCreate({
        entries: [0, 1, 2, 3, 4].map((binding) => ({
          binding,
          visibility: 4,
          buffer: { type: binding < 2 ? 'read-only-storage' : 'storage' },
        })),
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const layout = await backend.pipelineLayouts.getOrCreate([group, empty, empty, empty]);
      pipeline = await backend.pipelineCompiler.acquireCompute({
        layout,
        compute: { module, entryPoint: 'main' },
      });
      if (references) {
        referencePipeline = await backend.pipelineCompiler.acquireCompute({
          layout,
          compute: { module, entryPoint: 'references' },
        });
      }
      const raw = backend.createBufferResource({
        label: 'native root source',
        size: data.source.byteLength,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true,
      });
      buffers.push(raw);
      new Uint8Array(raw.getMappedRange()).set(new Uint8Array(data.source));
      raw.unmap();
      const parameters = backend.createBufferResource({
        label: 'native root offsets',
        size: data.parameters.byteLength,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true,
      });
      buffers.push(parameters);
      new Uint32Array(parameters.getMappedRange()).set(data.parameters);
      parameters.unmap();
      const positions = backend.createBufferResource({
        label: 'native root GPU positions',
        size: data.vertexCount * 12,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_SRC,
      });
      buffers.push(positions);
      const normals = backend.createBufferResource({
        label: 'native root GPU normals',
        size: data.vertexCount * 12,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_SRC,
      });
      buffers.push(normals);
      const indices = backend.createBufferResource({
        label: 'native root GPU triangles',
        size: data.triangleCount * 12,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDEX | GPUBufferUsage.COPY_SRC,
      });
      buffers.push(indices);
      const bindings = await backend.createBindGroup({
        layout: group.layout,
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      // This real compute belongs to resource upload/installation, not a new per-frame semantic pass.
      // Same queue ordering makes it visible to subsequent draws; no completion wait is required.
      const encoder = backend.createTextureWorkEncoder();
      const pass = encoder.beginComputePass({
        label: scenePassDefinitions.resourceUpload.label + ' / native root install',
      });
      pass.setPipeline(pipeline.pipeline!);
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(clusterCount);
      pass.end();
      if (referencePipeline !== undefined) {
        const dependent = encoder.beginComputePass({
          label: scenePassDefinitions.resourceUpload.label + ' / native vertex references',
        });
        dependent.setPipeline(referencePipeline.pipeline!);
        dependent.setBindGroup(0, bindings);
        dependent.dispatchWorkgroups(clusterCount);
        dependent.end();
      }
      backend.submitTextureWork(encoder);
      accepted = true;
      return new NativeRootGeometry(
        backend,
        positions,
        normals,
        indices,
        data.vertexCount,
        data.triangleCount * 3
      );
    } finally {
      // Accepted command buffers retain native references; destroy removes client resource leases without waiting for idle.
      for (let i = 0; i < (accepted ? 2 : buffers.length); i++) {
        backend.releaseBufferResource(buffers[i]!);
      }
      if (referencePipeline !== undefined) {
        backend.pipelineCompiler.release(referencePipeline);
      }
      if (pipeline !== undefined) {
        backend.pipelineCompiler.release(pipeline);
      }
      if (module !== undefined) {
        backend.shaderCompiler.release(module);
      }
    }
  }
  /**
   * @returns No value; existing Backend transaction protects any current encoded borrowers.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._backend.releaseBufferResource(this.positions);
    this._backend.releaseBufferResource(this.normals);
    this._backend.releaseBufferResource(this.indices);
  }
}
