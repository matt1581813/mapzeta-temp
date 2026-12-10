/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import type {
  GpuBufferManager,
  GpuBufferManagerStatistics,
} from '../../../src/render/gpu/buffers/GpuBufferManager.js';
import type {
  GpuBufferAllocation,
  GpuBufferPool,
  GpuBufferPoolStatistics,
  PreparedPoolBufferBinding,
} from '../../../src/render/gpu/buffers/GpuBufferPool.js';
import probeCode from './probe.wgsl';

interface Budget {
  devices: number;
  scenarios: number;
  submitsPerScenario: number;
  totalSubmits: number;
  livePoolBanks: number;
  cumulativePoolBanks: number;
  bankBytes: number;
  extraBufferBytes: number;
  singleExtraBufferBytes: number;
}
interface Request {
  canvas: OffscreenCanvas;
  width: number;
  height: number;
  deviceId: string;
  budget: Budget;
}
interface CaseResult {
  id: string;
  status: string;
  submits: number;
  details: Record<string, unknown>;
}
interface DeviceObservation {
  index: number;
  initializing: boolean;
  expectedLoss: boolean;
  scopes: number;
  lost?: { reason: string; message: string };
}
interface WorkerScope {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  addEventListener(type: string, callback: (event: PromiseRejectionEvent) => void): void;
}
const scope = self as unknown as WorkerScope;
const report = {
  status: 'running',
  cases: [] as CaseResult[],
  errors: [] as string[],
  devices: [] as Record<string, unknown>[],
  losses: [] as Record<string, unknown>[],
  native: {
    buffers: 0,
    bankCreates: 0,
    bankLive: 0,
    bankPeak: 0,
    extraBytes: 0,
    extraLiveBytes: 0,
    groupCreates: 0,
    pipelineCreates: 0,
    encoders: 0,
    submits: 0,
    initializationSubmits: 0,
    initializationCompletionWaits: 0,
    completionWaits: 0,
    bufferDestroys: 0,
  },
  maps: 0,
  raf: 0,
  rafTimes: [] as number[],
  submits: [] as { case: string; sequence: number }[],
  expectedValidation: [] as string[],
  final: {} as Record<string, unknown>,
  failure: '',
};
let currentCase: CaseResult | undefined;
let request: Request;
let current: TestDevice | undefined;
const observations = new WeakMap<GPUDevice, DeviceObservation>();

/** Actual prepared native consumer, with one fixed uniform slot per simultaneous probe. */
interface Probe {
  group: GPUBindGroup;
  pipeline: GPUComputePipeline;
  offsets: Uint32Array;
  parameters: Uint32Array;
  parameterOffset: number;
}
interface TestDevice {
  backend: WebGPUBackend;
  manager: GpuBufferManager;
  output: GPUBuffer;
  readback: GPUBuffer;
  parameters: GPUBuffer;
  parameterStride: number;
  staticLayout: GPUBindGroupLayout;
  dynamicLayout: GPUBindGroupLayout;
  staticPipeline: GPUComputePipeline;
  dynamicPipeline: GPUComputePipeline;
  observation: DeviceObservation;
}

/**
 * @private
 * @param condition Actual test evidence.
 * @param message Failed native contract.
 * @returns No value.
 * @throws Error on a failed assertion.
 */
function _assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/**
 * @private
 * @param action Actual CPU admission/ownership request.
 * @returns True only when the product rejects it.
 */
function _rejects(action: () => unknown): boolean {
  try {
    action();
    return false;
  } catch {
    return true;
  }
}

/**
 * @private
 * @param manager Real Manager.
 * @returns Explicit caller-owned accounting snapshot.
 */
function _managerStats(manager: GpuBufferManager): GpuBufferManagerStatistics {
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
  manager.readStatsInto(target);
  return target;
}

/**
 * @private
 * @param pool Real Pool.
 * @returns Explicit caller-owned complete Pool accounting.
 */
function _poolStats(pool: GpuBufferPool): GpuBufferPoolStatistics {
  const target = {
    poolId: 0,
    active: false,
    effectiveBankBytes: 0,
    bankCount: 0,
    retiringBankCount: 0,
    backingBytes: 0,
    pendingCreateReservedBytes: 0,
    budgetChargedBytes: 0,
    retiringBackingBytes: 0,
    allocationCount: 0,
    requestedBytes: 0,
    reservedBytes: 0,
    pinnedAllocationCount: 0,
    totalFreeBytes: 0,
    largestFreeRangeBytes: 0,
    largestAllocatableBytes: 0,
  };
  pool.readStatsInto(target);
  return target;
}

/**
 * @private
 * @param pool Real Pool.
 * @param bytes Logical request bytes.
 * @returns A genuine published handle.
 * @throws Error for admission failure.
 */
function _allocate(pool: GpuBufferPool, bytes: number): GpuBufferAllocation {
  const result = pool.tryAllocate(bytes);
  _assert('slot' in result, `Allocation failed: ${JSON.stringify(result)}`);
  return result;
}

/**
 * @private Observe actual native calls, enforce only this finite test's budget and call each original method.
 * @param device Actual requestDevice return value, before Backend initialization uses it.
 * @returns Its finite initialization/loss observation; no product decision is replaced.
 */
function _observeDevice(device: GPUDevice): DeviceObservation {
  const index = report.devices.length + 1;
  _assert(index <= request.budget.devices, 'Device creation budget exceeded.');
  const observation: DeviceObservation = { index, initializing: true, expectedLoss: false, scopes: 0 };
  observations.set(device, observation);
  report.devices.push({ index, phase: 'initializing' });
  const createBuffer = device.createBuffer.bind(device);
  const createGroup = device.createBindGroup.bind(device);
  const createPipeline = device.createComputePipelineAsync.bind(device);
  const createEncoder = device.createCommandEncoder.bind(device);
  const submit = device.queue.submit.bind(device.queue);
  const done = device.queue.onSubmittedWorkDone.bind(device.queue);
  const push = device.pushErrorScope.bind(device);
  const pop = device.popErrorScope.bind(device);
  /** Each parent is a real native allocation; distinguish test BANKs from bounded auxiliary buffers by fixed test labels. */
  device.createBuffer = (descriptor): GPUBuffer => {
    const bank = descriptor.label?.startsWith('PoolGate BANK') === true;
    if (bank) {
      _assert(descriptor.size <= request.budget.bankBytes, 'Single BANK byte budget exceeded.');
      _assert(report.native.bankLive < request.budget.livePoolBanks, 'Concurrent BANK budget exceeded.');
      _assert(
        report.native.bankCreates < request.budget.cumulativePoolBanks,
        'Cumulative BANK budget exceeded.'
      );
    } else {
      _assert(
        descriptor.size <= request.budget.singleExtraBufferBytes,
        'Single auxiliary buffer budget exceeded.'
      );
      _assert(
        descriptor.size <= request.budget.extraBufferBytes - report.native.extraBytes,
        'Cumulative auxiliary byte budget exceeded.'
      );
    }
    const buffer = createBuffer(descriptor);
    const destroy = buffer.destroy.bind(buffer);
    let destroyed = false;
    report.native.buffers++;
    if (bank) {
      report.native.bankCreates++;
      report.native.bankLive++;
      report.native.bankPeak = Math.max(report.native.bankPeak, report.native.bankLive);
    } else {
      report.native.extraBytes += descriptor.size;
      report.native.extraLiveBytes += descriptor.size;
    }
    /** Native destroy is still called; application-owned byte counters are not driver VRAM measurements. */
    buffer.destroy = (): undefined => {
      destroy();
      report.native.bufferDestroys++;
      if (!destroyed) {
        destroyed = true;
        if (bank) {
          report.native.bankLive--;
        } else {
          report.native.extraLiveBytes -= descriptor.size;
        }
      }
      return undefined;
    };
    return buffer;
  };
  /** Count actual native binding creation, including the deliberately invalid scoped request. */
  device.createBindGroup = (descriptor): GPUBindGroup => {
    const group = createGroup(descriptor);
    report.native.groupCreates++;
    return group;
  };
  /** Preserve the native pipeline Promise identity. */
  device.createComputePipelineAsync = (descriptor): Promise<GPUComputePipeline> => {
    report.native.pipelineCreates++;
    return createPipeline(descriptor);
  };
  /** Count the original Backend's encoder, with no extra submission owner. */
  device.createCommandEncoder = (descriptor): GPUCommandEncoder => {
    const encoder = createEncoder(descriptor);
    report.native.encoders++;
    return encoder;
  };
  /** Bound accepted submissions per actual scenario and for the whole session. */
  device.queue.submit = (commands): undefined => {
    _assert(report.native.submits < request.budget.totalSubmits, 'Total submit budget exceeded.');
    if (currentCase !== undefined) {
      _assert(currentCase.submits < request.budget.submitsPerScenario, 'Scenario submit budget exceeded.');
    }
    submit(commands);
    report.native.submits++;
    if (currentCase === undefined) {
      report.native.initializationSubmits++;
    } else {
      currentCase.submits++;
      report.submits.push({ case: currentCase.id, sequence: report.native.submits });
    }
    return undefined;
  };
  /** Initialization warmup is counted separately; this test never invokes whole-queue completion itself. */
  device.queue.onSubmittedWorkDone = (): Promise<undefined> => {
    if (observation.initializing) {
      report.native.initializationCompletionWaits++;
    } else {
      report.native.completionWaits++;
    }
    return done();
  };
  /** Track real cold error-scope stack balance; no per-frame scope is installed. */
  device.pushErrorScope = (filter): undefined => {
    push(filter);
    observation.scopes++;
    return undefined;
  };
  /** Pop the actual native scope before awaiting its real result. */
  device.popErrorScope = (): Promise<GPUError | null> => {
    observation.scopes--;
    return pop();
  };
  /** Every uncaptured native error is unexpected, including during initialization and cleanup. */
  device.addEventListener('uncapturederror', (event): void => {
    if (report.errors.length < 16) {
      report.errors.push(`GPU: ${event.error.message.slice(0, 2048)}`);
    } else {
      report.failure = 'GPU error output limit exceeded.';
    }
  });
  /** This is the actual native lost Promise, never a fabricated loss object. */
  void device.lost.then((info): void => {
    observation.lost = { reason: info.reason, message: info.message.slice(0, 2048) };
    report.losses.push({ device: index, ...observation.lost, expected: observation.expectedLoss });
    if (!observation.expectedLoss) {
      report.errors.push(`Unexpected device loss: ${info.reason}`);
    }
  });
  return observation;
}

/**
 * @private Initialize a real Backend on the transferred DOM canvas and prepare fixed GPU probe resources.
 * @returns The one current actual device context.
 * @throws Native or identity/budget failure.
 */
async function _setup(): Promise<TestDevice> {
  const backend = await WebGPUBackend.create(
    request.canvas,
    { width: request.width, height: request.height, clearColor: [0.03, 0.05, 0.08, 1] },
    { r: 0.03, g: 0.05, b: 0.08, a: 1 }
  );
  const device = backend.device;
  const observation = observations.get(device)!;
  try {
    observation.initializing = false;
    report.devices[observation.index - 1] = {
      index: observation.index,
      phase: 'backend-initialized',
      externalImageCopyWarmup: backend.externalImageCopyWarmup,
    };
    _assert(
      backend.externalImageCopyWarmup.status !== 'failed',
      `Product initialization warmup failed: ${JSON.stringify(backend.externalImageCopyWarmup)}`
    );
    const info = backend.adapterInfo;
    const identity = `${info.vendor} ${info.architecture} ${info.device} ${info.description}`;
    _assert(
      info.vendor.toLowerCase() === 'nvidia' && !/swiftshader|software|warp/i.test(identity),
      `Actual adapter is not hardware NVIDIA: ${identity}`
    );
    const disclosed = info.device.toLowerCase().replace(/^0x/, '');
    if (/^[0-9a-f]{4}$/.test(disclosed)) {
      _assert(disclosed === request.deviceId, 'Worker device ID disagrees with matched host PCI.');
    }
    const limits = device.limits;
    report.devices[observation.index - 1] = {
      index: observation.index,
      adapter: {
        vendor: info.vendor,
        architecture: info.architecture,
        device: info.device,
        description: info.description,
      },
      limits: {
        maxBufferSize: limits.maxBufferSize,
        maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize,
        minStorageBufferOffsetAlignment: limits.minStorageBufferOffsetAlignment,
        minUniformBufferOffsetAlignment: limits.minUniformBufferOffsetAlignment,
      },
      canvas: {
        width: request.canvas.width,
        height: request.canvas.height,
        theoreticalColorTargetBytes: request.width * request.height * 4,
      },
      pciCompared: /^[0-9a-f]{4}$/.test(disclosed),
      externalImageCopyWarmup: backend.externalImageCopyWarmup,
    };
    scope.postMessage({
      type: 'progress',
      adapter: identity,
      case: `device ${observation.index} initialized`,
    });
    const manager = backend.initializeBufferManager({
      budgetBytes: 131072,
      maximumBackings: 8,
      maximumPools: 4,
    });
    const output = backend.createBufferResource({
      label: 'PoolGate output',
      size: 256,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = backend.createBufferResource({
      label: 'PoolGate readback',
      size: 256,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const parameterStride = Math.max(16, limits.minUniformBufferOffsetAlignment);
    const parameters = backend.createBufferResource({
      label: 'PoolGate parameters',
      size: parameterStride * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const entries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: 'read-only-storage', minBindingSize: 4 },
      },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage', minBindingSize: 256 } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
    ];
    const staticLayout = await backend.createBindGroupLayout({ entries });
    const dynamicLayout = await backend.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'read-only-storage', minBindingSize: 4, hasDynamicOffset: true },
        },
        entries[1]!,
        entries[2]!,
      ],
    });
    const module = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'PoolGate u32 probe',
        stage: 'compute',
        entryPoints: ['main'],
        code: probeCode,
      }),
    });
    let staticPipeline: GPUComputePipeline;
    let dynamicPipeline: GPUComputePipeline;
    try {
      staticPipeline = await backend.createComputePipelineAsync({
        layout: await backend.createPipelineLayout({ bindGroupLayouts: [staticLayout] }),
        compute: { module: module.module!, entryPoint: 'main' },
      });
      dynamicPipeline = await backend.createComputePipelineAsync({
        layout: await backend.createPipelineLayout({ bindGroupLayouts: [dynamicLayout] }),
        compute: { module: module.module!, entryPoint: 'main' },
      });
    } finally {
      backend.shaderCompiler.release(module);
    }
    return {
      backend,
      manager,
      output,
      readback,
      parameters,
      parameterStride,
      staticLayout,
      dynamicLayout,
      staticPipeline,
      dynamicPipeline,
      observation,
    };
  } catch (error) {
    // _run cannot own a partially returned setup; this local Backend must release acquired native parents.
    observation.expectedLoss = true;
    try {
      backend.destroy();
      await device.lost;
    } catch (cleanupError) {
      report.errors.push(`Partial setup cleanup: ${String(cleanupError).slice(0, 2048)}`);
    }
    throw error;
  }
}

/**
 * @private
 * @param context Prepared real native context.
 * @param binding Product-prepared resource/window.
 * @param parameterSlot Stable uniform slot,0..3.
 * @param dynamic Whether layout declares dynamic storage offsets.
 * @returns A prepared actual BindGroup and reused upload vector.
 */
async function _probe(
  context: TestDevice,
  binding: PreparedPoolBufferBinding,
  parameterSlot = 0,
  dynamic = false
): Promise<Probe> {
  const group = await context.backend.createBindGroup({
    layout: dynamic ? context.dynamicLayout : context.staticLayout,
    entries: [
      {
        binding: 0,
        resource: { buffer: binding.resource.resource!, offset: binding.offset, size: binding.byteLength },
      },
      { binding: 1, resource: { buffer: context.output, size: 256 } },
      {
        binding: 2,
        resource: { buffer: context.parameters, offset: parameterSlot * context.parameterStride, size: 16 },
      },
    ],
  });
  const probe = {
    group,
    pipeline: dynamic ? context.dynamicPipeline : context.staticPipeline,
    offsets: new Uint32Array(dynamic ? [binding.dynamicOffset] : []),
    parameters: new Uint32Array([binding.dataOffset / 4, 0, 0, 0]),
    parameterOffset: parameterSlot * context.parameterStride,
  };
  return probe;
}

/**
 * @private
 * @param context Original device context.
 * @param probe Prepared fixed group.
 * @param outputIndex GPU output slot.
 * @param frameValue Distinct per-frame addend.
 * @returns No value; writes this frame's uniform values in queue order.
 */
function _upload(context: TestDevice, probe: Probe, outputIndex: number, frameValue = 0): void {
  probe.parameters[1] = outputIndex;
  probe.parameters[2] = frameValue;
  context.backend.device.queue.writeBuffer(context.parameters, probe.parameterOffset, probe.parameters);
}

/**
 * @private
 * @param context Original Backend resources.
 * @param encoder Its actual active frame encoder.
 * @param probes Cold-prepared native consumers.
 * @param copy Whether this frame ends with the bounded output copy.
 * @returns No value; never submits itself.
 */
function _encode(
  context: TestDevice,
  encoder: GPUCommandEncoder,
  probes: readonly Probe[],
  copy = true
): void {
  const pass = encoder.beginComputePass({ label: 'PoolGate actual storage probe' });
  for (const probe of probes) {
    pass.setPipeline(probe.pipeline);
    pass.setBindGroup(0, probe.group, probe.offsets);
    pass.dispatchWorkgroups(1);
  }
  pass.end();
  if (copy) {
    encoder.copyBufferToBuffer(context.output, 0, context.readback, 0, 256);
  }
}

/**
 * @private
 * @param backend Sole actual frame/submission owner.
 * @returns Completion of one native Worker rAF callback and Backend.draw.
 * @throws The actual draw failure without a timer fallback.
 */
function _draw(backend: WebGPUBackend): Promise<void> {
  return new Promise((resolveDraw, rejectDraw) => {
    /** Every frame is triggered by the Worker's actual native rAF. */
    scope.requestAnimationFrame((timestamp): void => {
      report.raf++;
      report.rafTimes.push(timestamp);
      try {
        backend.draw();
        resolveDraw();
      } catch (error) {
        rejectDraw(error);
      }
    });
  });
}

/**
 * @private
 * @param context Original Backend resources.
 * @param probes Already prepared groups.
 * @returns GPU readback bytes after one real frame, without a queue completion wait.
 */
async function _frame(context: TestDevice, probes: readonly Probe[]): Promise<Uint32Array> {
  context.backend.setFrameInspection({
    /** Encode into the original Backend frame. */ encode(encoder): void {
      _encode(context, encoder, probes);
    },
    /** No observer work for a normal frame. */ endFrame(): void {},
  });
  try {
    await _draw(context.backend);
  } finally {
    context.backend.setFrameInspection(undefined);
  }
  return await _read(context);
}

/**
 * @private
 * @param context Actual submitted readback buffer.
 * @returns A bounded copy of GPU-written u32 output.
 * @throws Native mapping failure.
 */
async function _read(context: TestDevice): Promise<Uint32Array> {
  report.maps++;
  await context.readback.mapAsync(GPUMapMode.READ);
  try {
    return new Uint32Array(context.readback.getMappedRange().slice(0));
  } finally {
    context.readback.unmap();
  }
}

/**
 * @private
 * @param id Fixed scenario identifier.
 * @param execute Actual case returning bounded observations.
 * @param validation Whether the already-current device can hold a legal cold scope.
 * @returns No value; retains failed cases before stopping.
 */
async function _case(
  id: string,
  execute: () => Promise<Record<string, unknown>>,
  validation = true
): Promise<void> {
  _assert(report.cases.length < request.budget.scenarios, 'Scenario count budget exceeded.');
  const row: CaseResult = { id, status: 'running', submits: 0, details: {} };
  report.cases.push(row);
  currentCase = row;
  scope.postMessage({ type: 'progress', case: id });
  const context = current;
  if (validation) {
    context!.backend.device.pushErrorScope('validation');
  }
  let failure: unknown;
  try {
    row.details = await execute();
  } catch (error) {
    failure = error;
  }
  if (validation) {
    try {
      const error = await context!.backend.device.popErrorScope();
      _assert(error === null, `Unexpected validation in ${id}: ${error?.message}`);
    } catch (error) {
      report.errors.push(`Legal-path scope: ${String(error).slice(0, 2048)}`);
      failure ??= error;
    }
  }
  row.status = failure === undefined ? 'passed' : 'failed';
  if (failure !== undefined) {
    row.details.failure = String(failure).slice(0, 2048);
    throw failure;
  }
  _assert(report.errors.length === 0 && report.failure === '', 'Unexpected native/asynchronous error.');
  currentCase = undefined;
}

/**
 * @private
 * @param context Actual device owner.
 * @returns No value; old application counters settle through the real protected Backend implementation.
 */
async function _cleanup(context: TestDevice): Promise<void> {
  context.backend.setFrameInspection(undefined);
  context.observation.expectedLoss = true;
  context.backend.destroy();
  await context.backend.device.lost;
}

/**
 * @private Run exactly the frozen native case sequence on one Worker and at most two sequential real devices.
 * @returns The full bounded report; errors retain partial real evidence.
 */
async function _run(): Promise<typeof report> {
  const requestDevice = GPUAdapter.prototype.requestDevice;
  /** Observe the actual device before Backend initialization warmup, then forward the original factory. */
  GPUAdapter.prototype.requestDevice = async function (
    this: GPUAdapter,
    descriptor?: GPUDeviceDescriptor
  ): Promise<GPUDevice> {
    const device = await requestDevice.call(this, descriptor);
    try {
      _observeDevice(device);
      return device;
    } catch (error) {
      const observation = observations.get(device);
      if (observation !== undefined) {
        observation.expectedLoss = true;
      }
      try {
        device.destroy();
        await device.lost;
      } catch (cleanupError) {
        report.errors.push(`Device observation cleanup: ${String(cleanupError).slice(0, 2048)}`);
      }
      throw error;
    }
  };
  let whole: GpuBufferPool | undefined;
  let range: GpuBufferPool | undefined;
  let retained: GpuBufferPool | undefined;
  let a!: GpuBufferAllocation;
  let b!: GpuBufferAllocation;
  let c!: GpuBufferAllocation;
  let active!: GpuBufferAllocation;
  let stableProbe!: Probe;
  try {
    current = await _setup();
    const first = current;
    const bankBytes = 1024;
    await _case('A.cross-bank', async () => {
      whole = first.manager.createPool({
        label: 'PoolGate BANK whole',
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        preferredBankBytes: bankBytes,
        budgetBytes: bankBytes * 2,
        maximumAllocations: 8,
        allocationAlignment: 4,
        bindingMode: 'whole-bank',
      });
      a = _allocate(whole, 16);
      b = _allocate(whole, 16);
      c = _allocate(whole, bankBytes);
      const bindings = [whole.prepareBinding(a), whole.prepareBinding(b), whole.prepareBinding(c)];
      const values = [17, 31, 59];
      for (let index = 0; index < bindings.length; index++) {
        first.backend.device.queue.writeBuffer(
          bindings[index]!.resource.resource!,
          bindings[index]!.dataOffset,
          new Uint32Array([values[index]!])
        );
      }
      const probes: Probe[] = [];
      for (let index = 0; index < bindings.length; index++) {
        const probe = await _probe(first, bindings[index]!, index);
        _upload(first, probe, index);
        probes.push(probe);
      }
      const output = await _frame(first, probes);
      _assert(output[0] === 17 && output[1] === 31 && output[2] === 59, 'Cross-BANK GPU sentinel mismatch.');
      _assert(
        bindings[0]!.resource.resource !== bindings[2]!.resource.resource && bindings[1]!.dataOffset !== 0,
        'Actual distinct BANK or nonzero dataOffset missing.'
      );
      return {
        values: Array.from(output.slice(0, 3)),
        distinctBuffers: true,
        nonzeroDataOffset: true,
        pool: _poolStats(whole),
      };
    });
    await _case('B.pin-and-reuse', async () => {
      const old = whole!.prepareBinding(b);
      const oldProbe = await _probe(first, old);
      _upload(first, oldProbe, 3);
      whole!.pin(b);
      let freeRejected = false;
      first.backend.setFrameInspection({
        /** Read the old data before attempting a prohibited free. */ encode(encoder): void {
          _encode(first, encoder, [oldProbe]);
          freeRejected = whole!.free(b) === false;
        },
        /** Actual submit completes the old packet borrow. */ endFrame(): void {},
      });
      try {
        await _draw(first.backend);
      } finally {
        first.backend.setFrameInspection(undefined);
      }
      const oldOutput = await _read(first);
      _assert(oldOutput[3] === 31 && freeRejected, 'Pinned old GPU command was not protected.');
      whole!.unpin(b);
      whole!.free(b);
      const replacement = _allocate(whole!, 16);
      const binding = whole!.prepareBinding(replacement);
      const staleRejected = _rejects(() => whole!.prepareBinding(b));
      _assert(
        staleRejected &&
          replacement.generation !== b.generation &&
          binding.resource === old.resource &&
          binding.dataOffset === old.dataOffset,
        'Generation/address reuse contract failed.'
      );
      first.backend.device.queue.writeBuffer(
        binding.resource.resource!,
        binding.dataOffset,
        new Uint32Array([77])
      );
      const probe = await _probe(first, binding);
      _upload(first, probe, 4);
      const output = await _frame(first, [probe]);
      _assert(output[4] === 77, 'Reused GPU storage did not contain the new sentinel.');
      whole!.free(a);
      whole!.free(replacement);
      whole!.free(c);
      whole!.destroy();
      _assert(_managerStats(first.manager).budgetChargedBytes === 0, 'Whole-BANK cleanup did not settle.');
      return {
        oldValue: oldOutput[3],
        newValue: output[4],
        pinFreeRejected: freeRejected,
        staleRejected,
        generationChanged: true,
        sameAddress: true,
      };
    });
    let rangeHandle!: GpuBufferAllocation;
    await _case('C.range-dynamic-padding', async () => {
      const alignment = first.backend.device.limits.minStorageBufferOffsetAlignment;
      const bytes = Math.max(1024, alignment * 4 + 16);
      _assert(bytes <= request.budget.bankBytes, 'Actual alignment cannot fit frozen BANK budget.');
      range = first.manager.createPool({
        label: 'PoolGate BANK range',
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        preferredBankBytes: bytes,
        budgetBytes: bytes,
        maximumAllocations: 4,
        allocationAlignment: 4,
        bindingMode: 'range',
        minimumBindingSize: 4,
      });
      rangeHandle = _allocate(range, alignment * 3 + 1);
      const binding = range.prepareBinding(rangeHandle, {
        offset: alignment,
        dynamicOffset: alignment,
        byteLength: 4,
      });
      const padding = range.prepareBinding(rangeHandle, { offset: alignment * 3, byteLength: 4 });
      _assert(padding.dataByteLength === 1, 'Physical padding was reported as logical data.');
      first.backend.device.queue.writeBuffer(
        binding.resource.resource!,
        binding.offset + binding.dynamicOffset,
        new Uint32Array([0x13579bdf])
      );
      const probe = await _probe(first, binding, 0, true);
      _upload(first, probe, 5);
      const output = await _frame(first, [probe]);
      _assert(output[5] === 0x13579bdf, 'Actual dynamic storage binding read the wrong subregion.');
      const overAllocationRejected = _rejects(() =>
        range!.prepareBinding(rangeHandle, { byteLength: alignment * 3 + 8 })
      );
      const overDeviceRejected = _rejects(() =>
        range!.prepareBinding(rangeHandle, {
          byteLength: first.backend.device.limits.maxStorageBufferBindingSize + 4,
        })
      );
      _assert(overAllocationRejected && overDeviceRejected, 'Illegal product window was accepted.');
      return {
        value: output[5],
        staticOffset: binding.offset,
        dynamicOffset: binding.dynamicOffset,
        paddingDataBytes: padding.dataByteLength,
        overAllocationRejected,
        overDeviceRejected,
      };
    });
    await _case('D.native-validation', async () => {
      const device = first.backend.device;
      const binding = range!.prepareBinding(rangeHandle, { byteLength: 4 });
      const misaligned = device.limits.minStorageBufferOffsetAlignment > 4;
      device.pushErrorScope('validation');
      const pending = first.backend.createBindGroup({
        layout: first.dynamicLayout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: binding.resource.resource!,
              offset: misaligned ? 4 : 0,
              size: misaligned ? 4 : 0,
            },
          },
          { binding: 1, resource: { buffer: first.output, size: 256 } },
          { binding: 2, resource: { buffer: first.parameters, size: 16 } },
        ],
      });
      const validation = device.popErrorScope();
      const [groupResult, validationResult] = await Promise.allSettled([pending, validation]);
      if (groupResult.status === 'rejected') {
        if (validationResult.status === 'rejected') {
          report.errors.push(
            `Expected-case scope also rejected: ${String(validationResult.reason).slice(0, 2048)}`
          );
        }
        throw groupResult.reason;
      }
      if (validationResult.status === 'rejected') {
        throw validationResult.reason;
      }
      const error = validationResult.value;
      _assert(
        error instanceof GPUValidationError,
        'Expected an actual GPUValidationError, not a JS exception or missing error.'
      );
      report.expectedValidation.push(error.message.slice(0, 2048));
      range!.free(rangeHandle);
      range!.destroy();
      return {
        nativeValidationError: true,
        errorName: error.constructor.name,
        rule: misaligned
          ? 'storage offset=4 is below actual alignment'
          : 'binding size=0 violates minBindingSize=4',
        message: error.message.slice(0, 2048),
      };
    });
    await _case('E.retirement-recovery', async () => {
      retained = first.manager.createPool({
        label: 'PoolGate BANK retained',
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        preferredBankBytes: bankBytes,
        budgetBytes: bankBytes,
        maximumAllocations: 4,
        allocationAlignment: 4,
        bindingMode: 'whole-bank',
      });
      const old = _allocate(retained, 32);
      const binding = retained.prepareBinding(old);
      const probe = await _probe(first, binding);
      const oldNative = binding.resource.resource!;
      first.backend.device.queue.writeBuffer(oldNative, binding.dataOffset, new Uint32Array([123]));
      _upload(first, probe, 6);
      let retiringCharged = false;
      let logicalRetired = false;
      first.backend.setFrameInspection({
        /** Encode first; retire this entire parent without another lookup or range overwrite. */ encode(
          encoder
        ): void {
          _encode(first, encoder, [probe]);
          retained!.free(old);
          retained!.trimEmptyBanks();
          retiringCharged =
            _poolStats(retained!).retiringBackingBytes === bankBytes &&
            _managerStats(first.manager).retiringBackingBytes === bankBytes;
          logicalRetired = binding.resource.resource === undefined;
          _assert(retiringCharged && logicalRetired, 'Active encoder retirement was charged incorrectly.');
        },
        /** Actual accepted submit settles the existing resource owners. */ endFrame(): void {},
      });
      try {
        await _draw(first.backend);
      } finally {
        first.backend.setFrameInspection(undefined);
      }
      const oldOutput = await _read(first);
      const settledZero =
        _poolStats(retained).backingBytes === 0 && _managerStats(first.manager).backingBytes === 0;
      _assert(
        oldOutput[6] === 123 && settledZero,
        'Submitted encoded probe or retirement settlement failed.'
      );
      active = _allocate(retained, 32);
      const replacement = retained.prepareBinding(active);
      _assert(replacement.resource.resource !== oldNative, 'Retired parent was reused as a new native BANK.');
      first.backend.device.queue.writeBuffer(
        replacement.resource.resource!,
        replacement.dataOffset,
        new Uint32Array([151])
      );
      stableProbe = await _probe(first, replacement);
      _upload(first, stableProbe, 6);
      const output = await _frame(first, [stableProbe]);
      _assert(output[6] === 151, 'Post-retirement GPU recovery failed.');
      return {
        oldValue: oldOutput[6],
        recoveredValue: output[6],
        retiringCharged,
        logicalRetired,
        settledZero,
        differentParent: true,
      };
    });
    await _case('F.submit-boundaries', async () => {
      const beforeError = new Error('PoolGate expected pre-submit JS fault');
      const afterError = new Error('PoolGate expected post-submit JS fault');
      const serialBefore = first.backend.frameSubmissionSerial;
      first.backend.setFrameInspection({
        /** Discard encoded work after explicitly retiring its parent. */ encode(encoder): void {
          _encode(first, encoder, [stableProbe]);
          retained!.free(active);
          retained!.trimEmptyBanks();
          throw beforeError;
        },
        /** A discarded transaction reports no native acceptance. */ endFrame(submitted): void {
          _assert(!submitted, 'Pre-submit fault unexpectedly submitted.');
        },
      });
      let preSubmitCaught = false;
      try {
        await _draw(first.backend);
      } catch (error) {
        preSubmitCaught = error === beforeError;
      } finally {
        first.backend.setFrameInspection(undefined);
      }
      const serialAfterAbort = first.backend.frameSubmissionSerial;
      const abortLedgerZero =
        _poolStats(retained!).backingBytes === 0 && _managerStats(first.manager).backingBytes === 0;
      _assert(
        preSubmitCaught && serialBefore === serialAfterAbort && !first.backend.frameActive && abortLedgerZero,
        'Real discard/retirement semantics failed.'
      );
      active = _allocate(retained!, 32);
      const binding = retained!.prepareBinding(active);
      first.backend.device.queue.writeBuffer(
        binding.resource.resource!,
        binding.dataOffset,
        new Uint32Array([177])
      );
      stableProbe = await _probe(first, binding);
      _upload(first, stableProbe, 7);
      first.backend.setFrameInspection({
        /** Use the newly prepared actual native group. */ encode(encoder): void {
          _encode(first, encoder, [stableProbe]);
        },
        /** Throw only after the original native submit and owner settlement. */ endFrame(submitted): void {
          _assert(submitted && !first.backend.frameActive, 'Post-submit fault lacked acceptance.');
          throw afterError;
        },
      });
      let postSubmitCaught = false;
      try {
        await _draw(first.backend);
      } catch (error) {
        postSubmitCaught = error === afterError;
      } finally {
        first.backend.setFrameInspection(undefined);
      }
      const serialAfterPost = first.backend.frameSubmissionSerial;
      const output = await _read(first);
      _assert(
        postSubmitCaught && serialAfterPost === serialBefore + 1 && output[7] === 177,
        'Accepted GPU work was rolled back after observer failure.'
      );
      const recovered = await _frame(first, [stableProbe]);
      _assert(recovered[7] === 177, 'Next real frame did not recover.');
      return {
        preSubmitCaught,
        postSubmitCaught,
        serialBefore,
        serialAfterAbort,
        serialAfterPost,
        abortLedgerZero,
        recoveryValue: recovered[7],
      };
    });
    await _case('G.stable-eight-frames', async () => {
      const before = { ...report.native };
      const serial = first.backend.frameSubmissionSerial;
      const probes = [stableProbe];
      let frame = 0;
      first.backend.setFrameInspection({
        /** Every native frame writes its own output slot using the current frame number. */ encode(
          encoder
        ): void {
          _encode(first, encoder, probes, frame === 8);
        },
        /** No per-frame resource/preparation work. */ endFrame(): void {},
      });
      try {
        for (frame = 1; frame <= 8; frame++) {
          _upload(first, stableProbe, 7 + frame, frame);
          await _draw(first.backend);
        }
      } finally {
        first.backend.setFrameInspection(undefined);
      }
      const output = await _read(first);
      const values = Array.from(output.slice(8, 16));
      _assert(
        values.every((value, index) => value === 178 + index),
        'Not all eight real GPU frames produced distinct output slots.'
      );
      const details = {
        frames: 8,
        values,
        submitsDelta: report.native.submits - before.submits,
        serialDelta: first.backend.frameSubmissionSerial - serial,
        encodersDelta: report.native.encoders - before.encoders,
        newBuffers: report.native.buffers - before.buffers,
        newBanks: report.native.bankCreates - before.bankCreates,
        newGroups: report.native.groupCreates - before.groupCreates,
        newPipelines: report.native.pipelineCreates - before.pipelineCreates,
        newCompletionWaits: report.native.completionWaits - before.completionWaits,
      };
      _assert(
        details.submitsDelta === 8 &&
          details.serialDelta === 8 &&
          details.encodersDelta === 8 &&
          details.newBuffers === 0 &&
          details.newBanks === 0 &&
          details.newGroups === 0 &&
          details.newPipelines === 0 &&
          details.newCompletionWaits === 0,
        'Stable native resource/submission contract changed.'
      );
      return details;
    });
    await _case(
      'H.actual-device-loss',
      async () => {
        _assert(first.observation.scopes === 0, 'Cold validation scopes remain open before real loss.');
        first.observation.expectedLoss = true;
        first.backend.device.destroy();
        const lost = await first.backend.device.lost;
        _assert(lost.reason === 'destroyed', `Unexpected actual loss reason: ${lost.reason}`);
        first.backend.invalidateDevice();
        const oldCreationRejected = _rejects(() =>
          first.manager.tryCreateBacking({ size: 4, usage: GPUBufferUsage.STORAGE })
        );
        const oldBindingRejected = _rejects(() => retained!.prepareBinding(active));
        _assert(
          oldCreationRejected &&
            oldBindingRejected &&
            !_managerStats(first.manager).active &&
            !_poolStats(retained!).active,
          'Lost device continued publishing resources.'
        );
        retained!.destroy();
        const poolLedgerZero =
          _poolStats(retained!).backingBytes === 0 && _poolStats(retained!).allocationCount === 0;
        const managerLedgerZero = _managerStats(first.manager).budgetChargedBytes === 0;
        await _cleanup(first);
        current = undefined;
        _assert(
          poolLedgerZero && managerLedgerZero && first.backend.resources.resourceCount === 0,
          'Old application ledgers did not settle.'
        );
        return {
          reason: lost.reason,
          actualLost: true,
          oldCreationRejected,
          oldBindingRejected,
          poolLedgerZero,
          managerLedgerZero,
          registryCount: first.backend.resources.resourceCount,
        };
      },
      false
    );
    await _case(
      'I.second-backend-recovery',
      async () => {
        current = await _setup();
        const second = current;
        second.backend.device.pushErrorScope('validation');
        const pool = second.manager.createPool({
          label: 'PoolGate BANK recovery',
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          preferredBankBytes: 1024,
          budgetBytes: 1024,
          maximumAllocations: 2,
          allocationAlignment: 4,
          bindingMode: 'whole-bank',
        });
        const handle = _allocate(pool, 16);
        const binding = pool.prepareBinding(handle);
        second.backend.device.queue.writeBuffer(
          binding.resource.resource!,
          binding.dataOffset,
          new Uint32Array([199])
        );
        const probe = await _probe(second, binding);
        _upload(second, probe, 0, 1);
        const output = await _frame(second, [probe]);
        _assert(
          output[0] === 200 && second.backend.frameSubmissionSerial === 1,
          'Second actual Backend failed GPU/presentation recovery.'
        );
        const error = await second.backend.device.popErrorScope();
        _assert(error === null, `Recovery validation failed: ${error?.message}`);
        pool.free(handle);
        pool.destroy();
        const finalZero =
          _poolStats(pool).backingBytes === 0 && _managerStats(second.manager).budgetChargedBytes === 0;
        await _cleanup(second);
        current = undefined;
        _assert(
          finalZero && second.backend.bufferCount === 0 && second.backend.resources.resourceCount === 0,
          'Recovery cleanup left application resources.'
        );
        return { value: output[0], finalZero, renderFrames: 1, vendorNvidia: true };
      },
      false
    );
    _assert(
      report.native.completionWaits === 0 &&
        report.native.bankLive === 0 &&
        report.native.extraLiveBytes === 0,
      'Final application native counters were not zero.'
    );
    _assert(
      report.errors.length === 0 && report.failure === '',
      'Unexpected errors survived the native sequence.'
    );
    report.final = {
      bankLive: report.native.bankLive,
      extraLiveBytes: report.native.extraLiveBytes,
      devices: report.devices.length,
      cases: report.cases.length,
    };
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = (error instanceof Error ? (error.stack ?? error.message) : String(error)).slice(0, 8192);
  } finally {
    if (current !== undefined) {
      try {
        await _cleanup(current);
      } catch (error) {
        report.errors.push(`Cleanup: ${String(error).slice(0, 2048)}`);
        report.status = 'failed';
      }
    }
    GPUAdapter.prototype.requestDevice = requestDevice;
  }
  return report;
}

/** Record unexpected asynchronous Worker faults independently from native case assertions. */
scope.addEventListener('unhandledrejection', (event): void => {
  report.errors.push(`Unhandled Worker rejection: ${String(event.reason).slice(0, 2048)}`);
});
/** Receive exactly one transferred DOM canvas and return actual bounded native evidence. */
scope.onmessage = async (event): Promise<void> => {
  request = event.data;
  try {
    scope.postMessage({ type: 'result', result: await _run() });
  } catch (error) {
    scope.postMessage({ type: 'result', result: { ...report, status: 'failed', failure: String(error) } });
  } finally {
    scope.close();
  }
};
