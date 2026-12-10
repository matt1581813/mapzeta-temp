/// <reference types="@webgpu/types" />
import { Cartesian3, Ellipsoid } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { Camera } from '../../../src/render/scene/Camera.js';
import AtmosphereConfiguration from '../../../src/shared/environment/AtmosphereConfiguration.js';
import { AtmosphereMedium } from '../../../src/render/features/environment/atmosphere/AtmosphereMedium.js';
import { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { AtmosphereLightSnapshot } from '../../../src/render/features/environment/atmosphere/AtmosphereView.js';
import geometryCode from '../../../src/render/features/environment/atmosphere/shaders/atmosphereViewGeometry.wgsl';
import { withAtmosphereViewGeometry } from '../../../src/render/features/environment/atmosphere/AtmosphereShaderSource.js';
import samplingTemplate from '../../../src/render/features/environment/atmosphere/shaders/aerialSampling.wgsl';
import groundBoundaryCode from '../../../src/render/features/environment/atmosphere/shaders/groundBoundarySampling.wgsl';
import compositeTemplate from '../../../src/render/features/postProcess/hdr/shaders/atmosphereHdrComposite.wgsl';
import aerialResolve from '../../../src/render/gpu/shaderLibrary/atmosphereAerialResolve.wgsl';
import highResolve from '../../../src/render/gpu/shaderLibrary/atmosphereAerialResolveHorizon.wgsl';
import { AerialNumericalFixture } from './AerialNumericalFixture.js';
import type { AerialSample } from './AerialNumericalFixture.js';
import type {
  ResolvedAtmosphere,
  AtmosphereOptions,
} from '../../../src/shared/environment/AtmosphereTypes.js';
import { ComputeSubmissionProbe } from '../shared/ComputeSubmissionProbe.js';
import { ColumnReconstructionFixture } from './ColumnReconstructionFixture.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const ellipsoid = new Ellipsoid(6360000, 6360000, 6360000);
const errors: string[] = [];
const counts = {
  textures: 0,
  views: 0,
  bindGroups: 0,
  buffers: 0,
  computePasses: 0,
  computePipelines: 0,
  bufferWrites: 0,
};
let backend: WebGPUBackend;
let camera: Camera;
let medium: AtmosphereMedium;
let view: AtmosphereViewRenderer | undefined;
let configuration: AtmosphereConfiguration;
let encoder: GPUCommandEncoder | undefined;
let light: AtmosphereLightSnapshot = {
  revision: 1,
  solar: true,
  direction: [0.6, 0, 0.8],
  color: [1, 1, 1],
  illuminanceLux: 50000,
  moonDirection: [0.6, 0, 0.8],
  moonColor: [1, 1, 1],
  moonIlluminanceLux: 0,
};
let mediumRunning = true;
let query:
  | {
      pipeline: GPUComputePipeline;
      groups: GPUBindGroup[];
      uniform: GPUBindGroup;
      params: GPUBuffer;
      output: GPUBuffer;
      readback: GPUBuffer;
    }
  | undefined;
let readRequested = false;
const queryData = new Float32Array([0.5, 0.5, 10000, 0]);
let numerical: AerialNumericalFixture | undefined;
let columnReconstruction: ColumnReconstructionFixture | undefined;
let skipViewEncode = false;
let horizonRead: { buffer: GPUBuffer; stride: number } | undefined;
let heldViewConfiguration: ResolvedAtmosphere | undefined;

/** Original isolated AP numerical fixtures use the real production kernel and same original frame transaction. */
async function _numerical(samples: readonly AerialSample[]) {
  const before = _state();
  numerical = await AerialNumericalFixture.create(backend, view!, samples);
  try {
    await _frames(1);
    return { before, after: _state(), ...(await numerical.read()) };
  } finally {
    numerical.destroy();
    numerical = undefined;
  }
}

/** Evaluate the actual sampler in one original native frame and retire all fixture resources. */
async function _columnReconstruction() {
  const before = _state();
  columnReconstruction = new ColumnReconstructionFixture(backend);
  try {
    await columnReconstruction.prepare();
    await _frames(1);
    return { before, values: await columnReconstruction.read() };
  } finally {
    columnReconstruction.destroy();
    columnReconstruction = undefined;
  }
}

/** Observe one changed/rejected/retried/stable real frame without an extra query dispatch or implicit recovery.
 * @param mode Changed/reject move the actual Camera once;retry/stable keep its current state.
 * @returns Actual before/after view proofs and the exact original encoder/command-buffer/submit observations.
 * @throws Only setup/native failures outside the captured frame failure,which is returned as evidence.
 */
async function _computeContract(mode: 'changed' | 'reject' | 'retry' | 'stable') {
  const before = _state();
  if (mode === 'changed' || mode === 'reject') {
    camera.move(Cartesian3.UNIT_Z, 10);
  }
  const probe = new ComputeSubmissionProbe(backend, mode === 'reject');
  let failure: string | undefined;
  try {
    try {
      await _frames(1);
    } catch (error) {
      failure = String(error);
    }
    return { before, after: _state(), failure, observation: probe.snapshot };
  } finally {
    probe.stop();
  }
}

/** Fail on an actual unencoded/native-submit boundary; only the original accepted serial may publish all view outputs. */
async function _frameFault(fault: string) {
  const before = _state();
  const submit = backend.device.queue.submit.bind(backend.device.queue);
  const nativeEnd = backend.endNativeFrame.bind(backend);
  camera.move(Cartesian3.UNIT_Z, 10);
  let failure;
  if (fault === 'noEncode') {
    skipViewEncode = true;
  }
  if (fault === 'beforeSubmit') {
    backend.device.queue.submit = () => {
      throw new Error('intentional view before-submit failure');
    };
  }
  if (fault === 'afterSubmit') {
    backend.endNativeFrame = () => {
      nativeEnd();
      throw new Error('intentional view after-submit observer failure');
    };
  }
  try {
    await _frames(1);
  } catch (error) {
    failure = String(error);
  } finally {
    backend.device.queue.submit = submit;
    backend.endNativeFrame = nativeEnd;
  }
  const after = _state();
  const recovered = await _read(10000);
  return { before, after, failure, recovered };
}
/** Hold a genuine native creation result, cancel its pending owner, and then let real cleanup release the late object. */
async function _preparationFault(kind: 'pipeline' | 'binding' | 'partialView') {
  const before = _state();
  const controller = new AbortController();
  const pipeline = backend.createComputePipelineAsync.bind(backend);
  const group = backend.createBindGroup.bind(backend);
  const nativeView = backend.createTextureView.bind(backend);
  let release!: () => void;
  let entered!: () => void;
  let once = false;
  let views = 0;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  if (kind === 'pipeline') {
    backend.createComputePipelineAsync = async (descriptor) => {
      const value = await pipeline(descriptor);
      if (!once) {
        once = true;
        entered();
        await gate;
      }
      return value;
    };
  }
  if (kind === 'binding') {
    backend.createBindGroup = async (descriptor) => {
      const value = await group(descriptor);
      if (!once && Array.from(descriptor.entries).length === 3) {
        once = true;
        entered();
        await gate;
      }
      return value;
    };
  }
  if (kind === 'partialView') {
    backend.createTextureView = (parent, descriptor) => {
      if (++views === 2) {
        throw new Error('intentional view partial parent failure');
      }
      return nativeView(parent, descriptor);
    };
  }
  const work = AtmosphereViewRenderer.create({ backend, medium, ellipsoid, signal: controller.signal });
  let during;
  let failure;
  try {
    if (kind !== 'partialView') {
      await ready;
      during = _state();
      controller.abort();
      release();
    }
    const unexpected = await work;
    unexpected.destroy();
    throw new Error('Expected view preparation failure did not occur.');
  } catch (error) {
    failure = { name: (error as Error).name, message: String(error) };
  } finally {
    backend.createComputePipelineAsync = pipeline;
    backend.createBindGroup = group;
    backend.createTextureView = nativeView;
  }
  return { before, during, after: _state(), failure };
}
/** Replace a completed medium while the published old view retains pixels, then atomically exchange the prepared view owner. */
async function _replaceQuality(quality: 'low' | 'standard' | 'high') {
  const before = await _read(10000);
  heldViewConfiguration = configuration.getResolved();
  configuration.update({ enabled: true, quality });
  medium.request(configuration.getResolved());
  await medium.prepare();
  await _frames(quality === 'high' ? 14 : quality === 'standard' ? 8 : 4);
  const retained = await _read(10000);
  const next = await AtmosphereViewRenderer.create({ backend, medium, ellipsoid });
  const during = _state();
  _releaseQuery();
  view!.destroy();
  view = next;
  heldViewConfiguration = undefined;
  await _prepareQuery();
  return { before, retained, during, prepared: _state(), first: await _read(10000) };
}
/** Recreate the actual producer/view after full teardown while retaining the same Backend/device. */
async function _recreate() {
  _releaseQuery();
  view!.destroy();
  view = undefined;
  medium.destroy();
  medium = new AtmosphereMedium(backend);
  mediumRunning = true;
  configuration = new AtmosphereConfiguration();
  configuration.update({ enabled: true, quality: 'low' });
  medium.request(configuration.getResolved());
  await medium.prepare();
  await _frames(4);
  view = await AtmosphereViewRenderer.create({ backend, medium, ellipsoid });
  await _prepareQuery();
  return await _read(10000);
}
/** Copy every high-quality horizon texel in the same original view submission, including empty/ground-clipped depth cells. */
async function _readHorizon() {
  const output = view!.outputs[0]!.horizon!;
  const stride = Math.ceil((output.width * 8) / 256) * 256;
  const buffer = backend.createBufferResource({
    size: stride * output.height * output.depth,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  horizonRead = { buffer, stride };
  try {
    const state = await _frames(1);
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      const data = new DataView(buffer.getMappedRange());
      let nonfinite = 0;
      let negative = 0;
      let invalidTransmission = 0;
      let firstLayerErrors = 0;
      let maximum = 0;
      let minimumTransmission = 1;
      const last: number[] = [];
      for (let z = 0; z < output.depth; z++) {
        for (let y = 0; y < output.height; y++) {
          for (let x = 0; x < output.width; x++) {
            for (let channel = 0; channel < 4; channel++) {
              const word = data.getUint16((z * output.height + y) * stride + x * 8 + channel * 2, true);
              const sign = (word & 32768) === 0 ? 1 : -1;
              const exponent = (word >>> 10) & 31;
              const fraction = word & 1023;
              const value =
                exponent === 0
                  ? sign * 2 ** -14 * (fraction / 1024)
                  : exponent === 31
                    ? fraction === 0
                      ? sign * Infinity
                      : NaN
                    : sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
              if (!Number.isFinite(value)) {
                nonfinite++;
              }
              if (value < 0) {
                negative++;
              }
              if (channel === 3) {
                if (value < 0 || value > 1) {
                  invalidTransmission++;
                }
                minimumTransmission = Math.min(minimumTransmission, value);
              } else {
                maximum = Math.max(maximum, value);
              }
              if (z === 0 && value !== (channel === 3 ? 1 : 0)) {
                firstLayerErrors++;
              }
              if (
                z === output.depth - 1 &&
                x === Math.floor(output.width / 2) &&
                y === Math.floor(output.height / 2)
              ) {
                last.push(value);
              }
            }
          }
        }
      }
      return {
        state,
        width: output.width,
        height: output.height,
        depth: output.depth,
        nonfinite,
        negative,
        invalidTransmission,
        firstLayerErrors,
        maximum,
        minimumTransmission,
        last,
      };
    } finally {
      buffer.unmap();
    }
  } finally {
    horizonRead = undefined;
    backend.releaseBufferResource(buffer);
  }
}
/** Release only the diagnostic reader; native view and medium owners retain their independent lifetimes. */
function _releaseQuery() {
  if (query !== undefined) {
    for (const buffer of [query.params, query.output, query.readback]) {
      backend.releaseBufferResource(buffer);
    }
    query = undefined;
  }
}

/** Explicit inspection outside the actual frame; native texture IDs come from the production registry. */
function _state() {
  const front = view?.front;
  return {
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    viewReady: view !== undefined,
    front:
      front === undefined
        ? undefined
        : {
            index: front.index,
            sky: backend.resources.get(front.sky.view)?.id,
            physicalColumn: backend.resources.get(front.physicalColumn.view)?.id,
            aerial: backend.resources.get(front.aerial.view)?.id,
            horizon: front.horizon === undefined ? undefined : backend.resources.get(front.horizon.view)?.id,
          },
    viewStats: view === undefined ? undefined : { ...view.statistics },
    loanOutside: view?.currentFrame === undefined,
    viewRevision: camera.frameView.viewRevision,
  };
}
/** Real Worker rAF drives the same Backend surface/medium/view transaction with actual Camera FrameView. */
async function _frames(count: number) {
  for (let index = 0; index < count; index++) {
    await new Promise<void>((resolve, reject) =>
      scope.requestAnimationFrame(() => {
        try {
          backend.draw(undefined, camera.frameView);
          resolve();
        } catch (error) {
          if (backend.frameActive) {
            backend.abortFrame();
          }
          reject(error);
        }
      })
    );
  }
  return _state();
}
/** Prepare a reader of actual producer textures and both exact product resolve functions.
 * Modification: Codex,2026-10-31 — include physical-only ground transport; analytic expectations remain independent of these shader bodies.
 */
async function _prepareQuery() {
  const compositeCode = withAtmosphereViewGeometry(compositeTemplate);
  const skySampling = compositeCode.slice(
    compositeCode.indexOf('fn atm_skyUv'),
    compositeCode.indexOf('fn atm_horizonInfo')
  );
  const physicalSampling = groundBoundaryCode.slice(
    0,
    groundBoundaryCode.indexOf('fn atm_sceneAerialResolved')
  );
  const standardResolve = aerialResolve.replace('fn atm_aerialResolved(', 'fn atm_aerialStandardResolved(');
  const device = backend.device;
  const params = backend.createBufferResource({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const output = backend.createBufferResource({
    size: 48,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = backend.createBufferResource({
    size: 48,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const code =
    withAtmosphereViewGeometry(geometryCode) +
    '\n' +
    skySampling +
    '\n' +
    withAtmosphereViewGeometry(samplingTemplate) +
    '\n' +
    physicalSampling +
    '\n' +
    standardResolve +
    '\n' +
    highResolve +
    '\n' +
    groundBoundaryCode
      .slice(groundBoundaryCode.indexOf('fn atm_sceneAerialResolved'))
      .replaceAll('atm_aerialResolved(', 'atm_aerialStandardResolved(')
      .replaceAll('atm_sceneAerialResolved(', 'atm_sceneAerialStandardResolved(') +
    '\n' +
    groundBoundaryCode.slice(groundBoundaryCode.indexOf('fn atm_sceneAerialResolved')) +
    `
@group(0) @binding(0) var aerialTexture:texture_3d<f32>;
@group(0) @binding(1) var horizonTexture:texture_3d<f32>;
@group(0) @binding(2) var aerialSampler:sampler;
@group(0) @binding(3) var<uniform> queryInput:vec4f;
@group(0) @binding(4) var<storage,read_write> observed:array<vec4f,3>;
@group(0) @binding(5) var skyTexture:texture_2d<f32>;
@group(0) @binding(6) var physicalColumnTexture:texture_2d<f32>;
@compute @workgroup_size(1) fn queryMain(){
 var value=atm_sceneAerialStandardResolved(queryInput.xy,queryInput.z);
 if(queryInput.w>.5){value=atm_sceneAerialResolved(queryInput.xy,queryInput.z);}
 observed[0]=vec4f(value.rgb*65536.0,value.a);
 let sky=atm_skySample(atm_skyUv(atm_pixelRay(queryInput.xy),queryInput.xy));
 observed[1]=vec4f(sky.rgb*65536.0,sky.a);
 observed[2]=vec4f(atmosphere.observer.w,atmosphere.aerialPerspective.x,atmosphere.aerialPerspective.w,0.0);
}`;
  const module = device.createShaderModule({ code });
  const material = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage', minBindingSize: 48 } },
      {
        binding: 5,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      },
    ],
  });
  const passLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 512 } },
    ],
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [material, passLayout] }),
    compute: { module, entryPoint: 'queryMain' },
  });
  const slot = view!.samplingUniformSlot;
  const uniform = device.createBindGroup({
    layout: passLayout,
    entries: [{ binding: 0, resource: { buffer: slot.buffer, offset: slot.offset, size: 512 } }],
  });
  const groups = view!.outputs.map((front) =>
    device.createBindGroup({
      layout: material,
      entries: [
        { binding: 0, resource: front.aerial.view },
        { binding: 1, resource: front.horizon?.view ?? front.aerial.view },
        { binding: 2, resource: front.sampler },
        { binding: 3, resource: { buffer: params } },
        { binding: 4, resource: { buffer: output } },
        { binding: 5, resource: front.sky.view },
        { binding: 6, resource: front.physicalColumn.view },
      ],
    })
  );
  query = { pipeline, groups, uniform, params, output, readback };
}
/** Read only after the actual same-frame compute/submit and native map completion; no GPU-idle wait or manufactured pixels. */
async function _read(distance: number) {
  queryData[2] = distance;
  queryData[3] = view!.outputs[0]!.horizon === undefined ? 0 : 1;
  backend.device.queue.writeBuffer(query!.params, 0, queryData);
  readRequested = true;
  const state = await _frames(1);
  await query!.readback.mapAsync(GPUMapMode.READ);
  const values = Array.from(new Float32Array(query!.readback.getMappedRange()));
  query!.readback.unmap();
  return { state, values };
}
/** Actual failed native submit after a prepared height change, followed by exact numeric A restoration without any LUT regeneration. */
async function _faultRevert() {
  const before = await _read(30);
  const submit = backend.device.queue.submit.bind(backend.device.queue);
  camera.move(Cartesian3.UNIT_Z, 900);
  backend.device.queue.submit = () => {
    throw new Error('intentional view before-submit failure');
  };
  let failure;
  try {
    await _frames(1);
  } catch (error) {
    failure = String(error);
  } finally {
    backend.device.queue.submit = submit;
  }
  const failed = _state();
  camera.move(Cartesian3.UNIT_Z, -900);
  const restored = await _read(30);
  return { before, failed, restored, failure, cameraZ: camera.positionWC.z };
}
/** Prepare one genuine GPU/Camera pair; no old renderer is run beneath the new component. */
async function _initialize(
  canvas: OffscreenCanvas,
  initialFault?: 'pipeline',
  initialAtmosphere?: AtmosphereOptions
) {
  backend = await WebGPUBackend.create(
    canvas,
    { width: 64, height: 32, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const write = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.bufferWrites++;
    write(...args);
  };
  const texture = device.createTexture.bind(device);
  const nativeView = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const compute = device.createComputePipelineAsync.bind(device);
  const nativeEncoder = device.createCommandEncoder.bind(device);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (parent, descriptor) => {
    counts.views++;
    return nativeView(parent, descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.bindGroups++;
    return group(descriptor);
  };
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  device.createComputePipelineAsync = (descriptor) => {
    counts.computePipelines++;
    return compute(descriptor);
  };
  device.createCommandEncoder = (descriptor) => {
    const created = nativeEncoder(descriptor);
    const pass = created.beginComputePass.bind(created);
    created.beginComputePass = (options) => {
      counts.computePasses++;
      return pass(options);
    };
    return created;
  };
  camera = new Camera(
    64,
    32,
    {
      view: {
        destination: new Cartesian3(0, 0, 6360100),
        orientation: { direction: new Cartesian3(Math.sqrt(0.75), 0, 0.5), up: new Cartesian3(0, 0, 1) },
      },
      projection: { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 5e8 },
    },
    ellipsoid
  );
  configuration = new AtmosphereConfiguration();
  configuration.update(initialAtmosphere ?? { enabled: true });
  medium = new AtmosphereMedium(backend);
  medium.request(configuration.getResolved());
  await medium.prepare();
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  backend.beginFrame = () => {
    encoder = begin();
    if (mediumRunning) {
      medium.beginFrame(() => true);
    }
    view?.beginFrame(
      camera.frameView,
      backend.width,
      backend.height,
      light,
      heldViewConfiguration ?? configuration.getResolved()
    );
    return encoder;
  };
  backend.endFrame = () => {
    try {
      if (mediumRunning) {
        medium.encode(encoder!);
      }
      if (view !== undefined) {
        if (backend.currentFrameInputs?.view !== camera.frameView) {
          throw new Error('Actual same-frame Camera input was not used.');
        }
        if (skipViewEncode) {
          skipViewEncode = false;
        } else {
          view.encode(encoder!);
        }
      }
      numerical?.encode(encoder!);
      columnReconstruction?.encode(encoder!);
      if (readRequested) {
        readRequested = false;
        const frame = view!.currentFrame!;
        const pass = encoder!.beginComputePass();
        pass.setPipeline(query!.pipeline);
        pass.setBindGroup(0, query!.groups[frame.output.index]!);
        pass.setBindGroup(1, query!.uniform);
        pass.dispatchWorkgroups(1);
        pass.end();
        encoder!.copyBufferToBuffer(query!.output, 0, query!.readback, 0, 48);
      }
      if (horizonRead !== undefined) {
        const h = view!.currentFrame!.output.horizon!;
        encoder!.copyTextureToBuffer(
          { texture: h.texture },
          { buffer: horizonRead.buffer, bytesPerRow: horizonRead.stride, rowsPerImage: h.height },
          { width: h.width, height: h.height, depthOrArrayLayers: h.depth }
        );
      }
      end();
    } finally {
      view?.endFrame();
      if (mediumRunning) {
        medium.endFrame();
      }
      encoder = undefined;
    }
  };
  await _frames(configuration.getResolved().qualityID === 'high' ? 14 : 8);
  const preparation = initialFault === undefined ? undefined : await _preparationFault(initialFault);
  view = await AtmosphereViewRenderer.create({ backend, medium, ellipsoid });
  await _prepareQuery();
  return { ..._state(), preparation };
}
/** Test-only operation boundary; production resource/Camera/renderer classes perform the work. */
async function _operation(message: Record<string, unknown>) {
  switch (message.action) {
    case 'columnReconstruction':
      return await _columnReconstruction();
    case 'computeContract':
      return await _computeContract(message.mode as 'changed' | 'reject' | 'retry' | 'stable');
    case 'initialize':
      return await _initialize(
        message.canvas as OffscreenCanvas,
        message.initialFault as 'pipeline' | undefined,
        message.atmosphere as AtmosphereOptions | undefined
      );
    case 'frames':
      return await _frames(message.count as number);
    case 'state':
      return _state();
    case 'read':
      return await _read(message.distance as number);
    case 'numerical':
      return await _numerical(message.samples as unknown as readonly AerialSample[]);
    case 'fault':
      return await _frameFault(message.fault as string);
    case 'preparationFault':
      return await _preparationFault(message.kind as 'binding' | 'partialView');
    case 'quality':
      return await _replaceQuality(message.quality as 'low' | 'standard' | 'high');
    case 'horizon':
      return await _readHorizon();
    case 'projection':
      camera.setProjection(
        message.kind === 'orthographic'
          ? { kind: 'orthographic', width: 10000, near: 1, far: 5e8 }
          : { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 5e8 }
      );
      return _state();
    case 'resize':
      backend.applyResize(message.width as number, message.height as number);
      camera.resize(message.width as number, message.height as number);
      return _state();
    case 'recreate':
      return await _recreate();
    case 'invalidate': {
      backend.invalidateDevice();
      let failure;
      try {
        view!.beginFrame(camera.frameView, backend.width, backend.height, light);
      } catch (error) {
        failure = String(error);
      }
      return { failure, state: _state() };
    }
    case 'faultRevert':
      return await _faultRevert();
    case 'rotate':
      camera.setView({
        destination: camera.positionWC,
        orientation: { direction: new Cartesian3(0.1, 0, -1), up: new Cartesian3(0, 1, 0) },
      });
      return _state();
    case 'samplePose': {
      const h = message.heightMeters as number;
      const cosine = message.cosViewZenith as number;
      const mu = message.cosLightZenith as number;
      camera.setView({
        destination: new Cartesian3(0, 0, 6360000 + h),
        orientation: {
          direction: new Cartesian3(Math.sqrt(1 - cosine * cosine), 0, cosine),
          up: Math.abs(cosine) > 0.99 ? new Cartesian3(0, 1, 0) : new Cartesian3(0, 0, 1),
        },
      });
      light = {
        ...light,
        revision: light.revision + 1,
        direction: [Math.sqrt(1 - mu * mu), 0, mu],
        illuminanceLux: message.lux as number,
      };
      return _state();
    }
    case 'glow':
      configuration.update({
        enabled: true,
        style: 'dreamyBloomSun',
        quality: configuration.getResolved().qualityID,
        parameters: medium.scheduler.active!.resolved.parameters,
      });
      return _state();
    case 'color':
      configuration.update({
        enabled: true,
        color: { contrast: (message.contrast as number | undefined) ?? 2, saturation: 0 },
      });
      return _state();
    case 'destroyProducer':
      medium.destroy();
      mediumRunning = false;
      return _state();
    case 'destroy':
      _releaseQuery();
      view?.destroy();
      view = undefined;
      medium.destroy();
      const state = _state();
      backend.destroy();
      return { state, errors };
    default:
      throw new Error('Unknown atmosphere view test operation.');
  }
}
scope.onmessage = (event) => {
  void _operation(event.data as Record<string, unknown>).then(
    (result) => scope.postMessage({ id: event.data.id, result }),
    (error) => scope.postMessage({ id: event.data.id, error: (error as Error).stack ?? String(error) })
  );
};
