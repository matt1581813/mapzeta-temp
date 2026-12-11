import assert from 'node:assert/strict';
import { WebGPUBackend } from '../../src/render/gpu/WebGPUBackend.js';
import type {
  GpuBufferManagerOptions,
  GpuBufferManagerStatistics,
} from '../../src/render/gpu/buffers/GpuBufferManager.js';

/** Native memory only;the production Backend/Registry/Manager decide ownership and retirement. */
class NativeBuffer {
  readonly bytes: ArrayBuffer;
  destroys = 0;
  /**
   * @param size Exact native capacity in bytes.
   */
  constructor(
    readonly size: number,
    private readonly _destroyed: (buffer: NativeBuffer) => void
  ) {
    this.bytes = new ArrayBuffer(size);
  }
  /**
   * @returns Native mapped bytes used by the real installation parameter writer.
   */
  getMappedRange(): ArrayBuffer {
    return this.bytes;
  }
  /**
   * @returns No value;the native mapping ends without affecting product ownership.
   */
  unmap(): void {}
  /**
   * @returns No value;observe physical destruction without implementing retirement policy.
   */
  destroy(): void {
    this.destroys++;
    this._destroyed(this);
  }
}

/**
 * @private Restore a captured browser-global descriptor after an isolated test.
 * @param name Native global name.
 * @param descriptor Original descriptor,or absence.
 * @returns No value;Node globals regain their exact previous descriptors.
 */
function _restore(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(globalThis, name);
  } else {
    Object.defineProperty(globalThis, name, descriptor);
  }
}

/**
 * Create only native API doubles around the real Backend,Manager,Registry and frame transaction.
 * @param options Optional explicit manager budget,simulated device buffer limit and native creation fault position.
 * @returns Real backend;native-only counters,buffer identities and fault seams;caller-owned statistics and cleanup.
 * @throws Original Backend initialization errors after restoring the native globals.
 */
export async function createNativeGeometryBackingFixture(
  options: { managerOptions?: GpuBufferManagerOptions; maxBufferSize?: number; failAt?: number } = {}
) {
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const usageBefore = Object.getOwnPropertyDescriptor(globalThis, 'GPUBufferUsage');
  const textureBefore = Object.getOwnPropertyDescriptor(globalThis, 'GPUTextureUsage');
  const live = new Set<GPUBuffer>();
  const buffers: NativeBuffer[] = [];
  const descriptors: GPUBufferDescriptor[] = [];
  const released: GPUBuffer[] = [];
  const state = {
    creates: 0,
    failAt: options.failAt ?? 0,
    nativeFailure: new Error('native allocation failure'),
    failSubmit: false,
    submits: 0,
    encoders: 0,
    bindings: 0,
    computes: 0,
    finishes: 0,
    deviceDestroys: 0,
    hold: undefined as Promise<void> | undefined,
    entered: undefined as (() => void) | undefined,
    parameters: [] as Uint32Array[],
    groups: [] as GPUBindGroupDescriptor[],
  };
  const device = {
    limits: {
      maxTextureDimension2D: 8192,
      maxBindGroups: 4,
      minUniformBufferOffsetAlignment: 256,
      maxUniformBufferBindingSize: 65536,
      minStorageBufferOffsetAlignment: 256,
      maxBufferSize: options.maxBufferSize ?? 32 * 1024 * 1024,
      maxStorageBufferBindingSize: 32 * 1024 * 1024,
      maxComputeWorkgroupsPerDimension: 65535,
    },
    features: new Set<string>(),
    /**
     * @param descriptor Actual Backend descriptor.
     * @returns Native memory identity;no allocation algorithm.
     */
    createBuffer(descriptor: GPUBufferDescriptor) {
      state.creates++;
      if (state.creates === state.failAt) {
        throw state.nativeFailure;
      }
      const buffer = new NativeBuffer(
        descriptor.size,
        /** Observe native destruction exactly once. */ (b) => {
          assert.equal(b.destroys, 1);
          const native = b as unknown as GPUBuffer;
          assert.equal(live.delete(native), true);
          released.push(native);
        }
      );
      buffers.push(buffer);
      descriptors.push(descriptor);
      live.add(buffer as unknown as GPUBuffer);
      return buffer as unknown as GPUBuffer;
    },
    /**
     * @returns A native texture port for the Backend's discarded startup attachment probe.
     */
    createTexture(descriptor: GPUTextureDescriptor) {
      const size = descriptor.size as GPUExtent3DDict & readonly number[];
      return {
        format: descriptor.format,
        width: size.width ?? size[0] ?? 1,
        height: size.height ?? size[1] ?? 1,
        depthOrArrayLayers: size.depthOrArrayLayers ?? size[2] ?? 1,
        mipLevelCount: descriptor.mipLevelCount ?? 1,
        sampleCount: descriptor.sampleCount ?? 1,
        usage: descriptor.usage,
        createView() {
          return {};
        },
        destroy() {},
      } as unknown as GPUTexture;
    },
    /**
     * @returns Native shader diagnostics only;the real compiler/cache remain active.
     */
    createShaderModule() {
      return {
        async getCompilationInfo() {
          return { messages: [] };
        },
      } as unknown as GPUShaderModule;
    },
    /**
     * @returns Native scope entry;no product validation is copied.
     */
    pushErrorScope() {},
    /**
     * @returns A successful native validation scope.
     */
    async popErrorScope() {
      return null;
    },
    /**
     * @returns Actual native layout identity selected by the production cache.
     */
    createBindGroupLayout() {
      return {} as GPUBindGroupLayout;
    },
    /**
     * @returns Native ordered layout identity.
     */
    createPipelineLayout() {
      return {} as GPUPipelineLayout;
    },
    /**
     * @returns Native async compute pipeline identity.
     */
    async createComputePipelineAsync() {
      return {} as GPUComputePipeline;
    },
    async createRenderPipelineAsync() {
      return {} as GPURenderPipeline;
    },
    /**
     * @param descriptor Actual resource binding.
     * @returns Native group;capture real uploaded parameters only.
     */
    createBindGroup(descriptor: GPUBindGroupDescriptor) {
      state.bindings++;
      state.groups.push(descriptor);
      const entries = Array.from(descriptor.entries);
      if (entries.length === 5 && descriptor.label !== 'native cross-BANK references') {
        const resource = entries[1]!.resource;
        if (
          typeof resource === 'object' &&
          resource !== null &&
          'buffer' in resource &&
          (resource.buffer as unknown as NativeBuffer | undefined)?.bytes instanceof ArrayBuffer
        ) {
          const parameter = resource as GPUBufferBinding;
          const raw = (parameter.buffer as unknown as NativeBuffer).bytes;
          const byteOffset = parameter.offset ?? 0;
          const byteLength = parameter.size ?? raw.byteLength - byteOffset;
          state.parameters.push(new Uint32Array(raw, byteOffset, byteLength / 4).slice());
        }
      }
      return {} as GPUBindGroup;
    },
    /**
     * @returns Native command ports;the real Backend controls encoder/submit/abort and retirement.
     */
    createCommandEncoder() {
      state.encoders++;
      return {
        /**
         * @returns Native startup capability pass.
         */ beginRenderPass() {
          return { setPipeline() {}, setBindGroup() {}, draw() {}, drawIndirect() {}, end() {} };
        },
        /**
         * @returns Native compute recording port for the unchanged installation.
         */ beginComputePass() {
          state.computes++;
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            dispatchWorkgroupsIndirect() {},
            end() {},
          };
        },
        /** Native command seam only; GPU data correctness is checked on the actual device. */
        copyBufferToBuffer() {},
        /** Native recording seam; actual cleared bytes are verified by the browser eviction tests. */
        clearBuffer() {},
        /**
         * @returns Finished native command identity.
         */ finish() {
          state.finishes++;
          return {};
        },
      } as unknown as GPUCommandEncoder;
    },
    queue: {
      /**
       * @returns No value;inject rejection only at the native queue acceptance boundary.
       */ submit() {
        if (state.failSubmit) {
          throw new Error('native submit rejected');
        }
        state.submits++;
      },
      writeBuffer(
        buffer: GPUBuffer,
        bufferOffset: number,
        data: ArrayBufferView | ArrayBuffer,
        dataOffset = 0,
        size?: number
      ) {
        const dst = (buffer as unknown as NativeBuffer).bytes;
        if (!(dst instanceof ArrayBuffer)) {
          return;
        }
        let src: Uint8Array;
        if (ArrayBuffer.isView(data)) {
          const elemBytes = (data as ArrayBufferView & { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
          const byteOffset = data.byteOffset + dataOffset * elemBytes;
          const byteLength = size !== undefined ? size * elemBytes : data.byteLength - dataOffset * elemBytes;
          src = new Uint8Array(data.buffer, byteOffset, byteLength);
        } else {
          const byteLength = size !== undefined ? size : data.byteLength - dataOffset;
          src = new Uint8Array(data, dataOffset, byteLength);
        }
        new Uint8Array(dst, bufferOffset, src.byteLength).set(src);
      },
    },
    /**
     * @returns No value;observe actual Backend device disposal.
     */ destroy() {
      state.deviceDestroys++;
    },
  };
  const canvas = {
    width: 8,
    height: 8,
    /**
     * @returns Native presentation context;the Backend owns its lifecycle.
     */ getContext() {
      return { configure() {}, unconfigure() {} };
    },
  } as unknown as OffscreenCanvas;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        async requestAdapter() {
          return {
            info: { vendor: 'native-boundary-only' },
            async requestDevice() {
              return device;
            },
          };
        },
        getPreferredCanvasFormat() {
          return 'rgba8unorm';
        },
      },
    },
  });
  Object.defineProperty(globalThis, 'GPUBufferUsage', {
    configurable: true,
    value: {
      MAP_READ: 1,
      MAP_WRITE: 2,
      COPY_SRC: 4,
      COPY_DST: 8,
      INDEX: 16,
      VERTEX: 32,
      UNIFORM: 64,
      STORAGE: 128,
      INDIRECT: 256,
      QUERY_RESOLVE: 512,
    },
  });
  Object.defineProperty(globalThis, 'GPUTextureUsage', {
    configurable: true,
    value: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  });
  /**
   * @private
   * @returns No value;restore only the three browser-global seams owned by this fixture.
   */
  const restore = () => {
    _restore('navigator', navigatorBefore);
    _restore('GPUBufferUsage', usageBefore);
    _restore('GPUTextureUsage', textureBefore);
  };
  let backend: WebGPUBackend;
  try {
    backend = await WebGPUBackend.create(
      canvas,
      { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
      { r: 0, g: 0, b: 0, a: 1 }
    );
    if (options.managerOptions !== undefined) {
      backend.initializeBufferManager(options.managerOptions);
    }
  } catch (error) {
    restore();
    throw error;
  }
  return {
    backend,
    state,
    live,
    buffers,
    descriptors,
    released,
    /**
     * @returns Native creation attempts outside product execution.
     */ get creates() {
      return state.creates;
    },
    /**
     * @returns Test-only accounting snapshot from the actual Manager;not a frame-time observer.
     */
    stats(): GpuBufferManagerStatistics {
      const target = {
        budgetBytes: 0,
        backingBytes: 0,
        pendingCreateReservedBytes: 0,
        budgetChargedBytes: 0,
        retiringBackingBytes: 0,
        backingCount: 0,
        pendingCreateCount: 0,
        retiringBackingCount: 0,
        peakBudgetChargedBytes: 0,
        deviceGeneration: 0,
        active: false,
      };
      backend.buffers!.readStatsInto(target);
      return target;
    },
    /**
     * @returns No value;retire through the production Backend before restoring external API globals.
     */
    close() {
      try {
        backend.destroy();
      } finally {
        restore();
      }
    },
  };
}
