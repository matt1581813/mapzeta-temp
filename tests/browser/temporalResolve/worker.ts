import { Cartesian3, Matrix4, OrthographicFrustum, PerspectiveFrustum } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ViewDepthState } from '../../../src/render/scene/ViewDepthState.js';
import { TemporalResolvePass } from '../../../src/render/features/temporalReconstruction/TemporalResolvePass.js';
import {
  temporalBackground,
  temporalCurrentTranslucency,
  temporalPreviousTranslucency,
  temporalTerrain,
} from '../../../src/render/features/temporalReconstruction/shaders/temporalSurfaceEncoding.js';
import { TemporalResolveParameters } from '../../../src/render/features/temporalReconstruction/TemporalResolveParameters.js';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { originalCases } from './originalCases.js';
import type { ResolveCase } from './originalCases.js';
import { verifyResolveLifetime } from './verifyResolveLifetime.js';
import type { TemporalResolvePassOptions } from '../../../src/render/features/temporalReconstruction/TemporalResolvePass.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface CoverageCase extends ResolveCase {
  readonly coveredZero?: boolean;
  readonly newEncoding?: boolean;
  readonly terrain?: boolean;
  readonly skyScale?: number;
  readonly groundScale?: number;
  readonly glass?: boolean;
  readonly glassNeighborOnly?: boolean;
  readonly fixedGlass?: boolean;
  readonly currentCornerDepth?: number;
  readonly currentColor?: number;
  readonly currentWeight?: number;
}
const glassFlags = temporalCurrentTranslucency | temporalPreviousTranslucency;
const stationaryGlassFlags = glassFlags | 16;
const glassCases: readonly CoverageCase[] = [
  {
    name: 'moving-fixed-glass-reprojects-its-own-surface-over-background',
    background: true,
    previous: 0.25,
    expected: 0.5,
    old: 0.4,
    result: 0.35,
    fixedGlass: true,
    flags: glassFlags,
  },
  {
    name: 'moving-fixed-glass-rejects-an-unrelated-prior-depth',
    background: true,
    previous: 0.75,
    expected: 0.5,
    old: 0.4,
    result: 0.2,
    fixedGlass: true,
    flags: glassFlags,
  },
  {
    name: 'stationary-glass-keeps-local-depth-match-through-coverage-change',
    previous: -0.375,
    previousCorner: -0.25,
    expected: 0.5,
    old: 0.4,
    result: 0.35,
    glass: true,
    flags: stationaryGlassFlags,
  },
  {
    name: 'stationary-glass-keeps-backing-when-a-thin-front-surface-appears',
    previous: -0.25,
    expected: 0.5,
    currentCornerDepth: 0.9,
    jitterPixels: 0.25,
    old: 0.4,
    result: 0.375,
    glass: true,
    flags: stationaryGlassFlags,
  },
  {
    name: 'stationary-glass-coverage-can-miss-the-current-taps',
    previous: -0.375,
    previousCorner: -0.25,
    expected: 0.5,
    old: 0.4,
    result: 0.35,
    glassNeighborOnly: true,
    flags: stationaryGlassFlags,
  },
  {
    name: 'stationary-glass-removed-locally-does-not-keep-stale-color',
    previous: -0.375,
    previousCorner: -0.25,
    expected: 0.5,
    old: 0.4,
    result: 0.2,
    flags: stationaryGlassFlags,
  },
  {
    name: 'stationary-glass-rejects-when-no-surface-depth-matches',
    previous: -0.375,
    expected: 0.5,
    old: 0.4,
    result: 0.2,
    glass: true,
    flags: stationaryGlassFlags,
  },
  {
    name: 'stationary-glass-rejects-new-geometry',
    previous: -0.25,
    expected: -1,
    old: 0.4,
    result: 0.2,
    glass: true,
    flags: stationaryGlassFlags,
  },
  {
    name: 'moving-glass-still-rejects-history',
    previous: -0.25,
    expected: 0.5,
    old: 0.4,
    result: 0.2,
    glass: true,
    flags: glassFlags,
  },
  {
    name: 'stationary-glass-fades-history-outside-current-color-bounds',
    previous: -0.25,
    expected: 0.5,
    old: 0.4,
    currentColor: 0.2,
    currentWeight: 0.01,
    result: 0.375,
    glass: true,
    flags: stationaryGlassFlags,
  },
];
const coverageCases: readonly CoverageCase[] = [
  {
    name: 'covered-far-zero-terrain',
    previous: 0,
    expected: 2,
    old: 0.4,
    result: 0.35,
    projection: 'orthographic',
    coveredZero: true,
    newEncoding: true,
    terrain: true,
  },
  {
    name: 'covered-far-zero-rejects-sky-history',
    previous: -1,
    expected: 2,
    old: 0.4,
    result: 0.2,
    projection: 'orthographic',
    coveredZero: true,
    newEncoding: true,
    terrain: true,
  },
  {
    name: 'background-rejects-covered-far-zero-neighbor',
    previous: -1,
    expected: 0,
    old: 0.4,
    result: 0.2,
    projection: 'orthographic',
    background: true,
    previousJitterPixels: 0.25,
    previousCorner: 0,
    newEncoding: true,
  },
  {
    name: 'covered-invalid-far-zero',
    previous: 0,
    expected: -1,
    old: 0.4,
    result: 0.2,
    projection: 'orthographic',
    coveredZero: true,
    newEncoding: true,
  },
  {
    name: 'rigid-expected-far-zero',
    previous: 0,
    expected: 0,
    old: 0.4,
    result: 0.35,
    projection: 'orthographic',
    newEncoding: true,
  },
  {
    name: 'covered-zero-footprint-preferred-over-background',
    previous: 0,
    expected: 2,
    old: 0.4,
    result: 0.375,
    projection: 'orthographic',
    coveredZero: true,
    newEncoding: true,
    footprint: true,
    terrain: true,
  },
  {
    name: 'covered-far-zero-depth-disocclusion',
    previous: 0.125,
    expected: 2,
    old: 0.4,
    result: 0.2,
    projection: 'orthographic',
    coveredZero: true,
    newEncoding: true,
    terrain: true,
  },
  {
    name: 'ground-exposure-compensation',
    previous: 0.5,
    expected: 0.5,
    old: 0.4,
    result: 0.2,
    groundScale: 0.5,
  },
  {
    name: 'sky-exposure-compensation',
    previous: 0,
    expected: 0,
    old: 0.4,
    result: 0.2,
    projection: 'orthographic',
    background: true,
    skyScale: 0.5,
  },
  { name: 'ground-history-rejection-flag', previous: 0.5, expected: 0.5, old: 0.4, result: 0.2, flags: 4 },
  { name: 'rigid-history-rejection-flag', previous: 0.5, expected: 0.5, old: 0.4, result: 0.2, flags: 1 },
  {
    name: 'terrain-history-rejection-flag',
    previous: 0,
    expected: 2,
    old: 0.4,
    result: 0.2,
    projection: 'orthographic',
    coveredZero: true,
    newEncoding: true,
    terrain: true,
    flags: 8,
  },
];

/**
 * @private Preserve original zero-as-empty fixtures explicitly at the new history ABI boundary;new covered0 samples bypass this conversion.
 */
function _historyDepth(value: number, test: CoverageCase): number {
  return value === 0 && !test.newEncoding ? -1 : value;
}
/**
 * @private Read the original(2,2)sample without a second submit or a production GPU-idle wait.
 */
async function _read(read: GPUBuffer, height: number): Promise<{ actual: number; rawDepth: number }> {
  await read.mapAsync(GPUMapMode.READ);
  try {
    const values = new Float32Array(read.getMappedRange());
    return { actual: values[2 * 64 + 2 * 4]!, rawDepth: values[height * 64 + 2 * 64 + 2]! };
  } finally {
    read.unmap();
  }
}

/** Run original22 independent expected colors against the actual prepared dual-output production pass.
 * @param canvas Actual transferred presentation canvas.
 * @returns Real pixels,new-coverage samples,stable-frame object counts and final native ownership.
 * @throws Actual compile,native,readback or resource failure;the host preserves unfavorable results.
 */
async function _run(canvas: OffscreenCanvas) {
  const width = 8;
  const height = 4;
  const backend = await WebGPUBackend.create(
    canvas,
    { width, height, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const history = new TemporalHistory(backend, { width, height });
  const parameters = new TemporalResolveParameters(history, {
    depthRelativeTolerance: 0.01,
    depthAbsoluteTolerance: 0.05,
    historyClampGamma: 1.25,
  });
  const values = parameters.values;
  const textures: GPUTexture[] = [];
  const passes: TemporalResolvePass[] = [];
  const roles: TemporalResolvePassOptions[] = [];
  const errors: string[] = [];
  const counts = { textures: 0, views: 0, groups: 0, buffers: 0, resolvePasses: 0, submits: 0 };
  const createTexture = device.createTexture.bind(device);
  const createView = backend.createTextureView.bind(backend);
  const createGroup = device.createBindGroup.bind(device);
  const createBuffer = device.createBuffer.bind(device);
  const createEncoder = device.createCommandEncoder.bind(device);
  const submit = device.queue.submit.bind(device.queue);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return createTexture(descriptor);
  };
  backend.createTextureView = (texture, descriptor) => {
    counts.views++;
    return createView(texture, descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return createGroup(descriptor);
  };
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return createBuffer(descriptor);
  };
  device.createCommandEncoder = (descriptor) => {
    const encoder = createEncoder(descriptor);
    const begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (descriptor) => {
      if (descriptor.label === 'TAA resolve and true raster-depth history') {
        counts.resolvePasses++;
      }
      return begin(descriptor);
    };
    return encoder;
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  let read: GPUBuffer | undefined;
  try {
    for (let index = 0; index < 5; index++) {
      textures.push(
        backend.createTextureResource({
          size: [width, height],
          format: 'rgba32float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
      );
    }
    const views = textures.map((texture) => backend.createTextureView(texture)) as [
      GPUTextureView,
      GPUTextureView,
      GPUTextureView,
      GPUTextureView,
      GPUTextureView,
    ];
    for (let index = 0; index < 2; index++) {
      const output = history.frames[index as 0 | 1];
      const role = { sources: views, output: { color: output.color.view, depth: output.depth.view }, values };
      roles.push(role);
      passes.push(new TemporalResolvePass(backend, role));
      await passes[index]!.prepare();
    }
    read = backend.createBufferResource({
      size: 256 * height * 2,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const pixels = Array.from({ length: 5 }, () => new Float32Array(width * height * 4));
    const results = [];
    for (const test of [...originalCases, ...glassCases, ...coverageCases]) {
      const item = test as CoverageCase;
      values.inverseProjection.fill(0);
      values.reprojection.fill(0);
      for (let axis = 0; axis < 4; axis++) {
        values.inverseProjection[axis * 5] = 1;
        values.reprojection[axis * 5] = 1;
      }
      values.viewportWeight.set([width, height, item.currentWeight ?? 0.25, 1]);
      values.rejection.set([0.01, 0.05, 1, 0]);
      values.options.set([1.25, item.groundScale ?? 1, item.skyScale ?? 1, item.flags ?? 0]);
      values.jitter.fill(0);
      if (item.projection) {
        const frustum =
          item.projection === 'orthographic'
            ? new OrthographicFrustum({ width: 8, aspectRatio: 2, near: 1, far: 100 })
            : new PerspectiveFrustum({ fov: Math.PI / 3, aspectRatio: 2, near: 1, far: 100 });
        const depth = new ViewDepthState().prepare({
          frustum,
          viewMatrix: Matrix4.IDENTITY,
          viewport: { x: 0, y: 0, width, height },
        });
        const reprojection = Matrix4.multiplyByTranslation(
          depth.projection,
          new Cartesian3(item.translation ?? 0, 0, 0),
          new Matrix4()
        );
        for (let index = 0; index < 16; index++) {
          values.inverseProjection[index] = depth.inverseProjection[index]!;
          values.reprojection[index] = reprojection[index]!;
        }
        values.rejection[3] = depth.renderFar ?? 0;
      }
      values.jitter[0] = (item.jitterPixels ?? (item.footprint ? 0.25 : 0)) / width;
      values.jitter[2] = (item.previousJitterPixels ?? 0) / width;
      const raw = item.coveredZero ? 0 : 0.5;
      const marker = item.background ? temporalBackground : item.terrain ? temporalTerrain : item.expected;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const index = (y * width + x) * 4;
          const c = item.currentColor ?? ((x + y) % 2 === 0 ? 0.2 : 0.6);
          const old = item.gradient ? 0.25 + 0.02 * x : item.old;
          pixels[0]!.set([c, c, c, 1], index);
          // The fixed glass ABI packs raw depth 0.25 as exponent -1 (biased to -5) and mantissa 0.5.
          pixels[1]!.set(item.fixedGlass ? [-5, 0.5, 0, 0] : [item.glass ? 3 : 0, 0, 0, 0], index);
          pixels[2]!.set([item.background ? 0 : raw, marker, 0, 0], index);
          pixels[3]!.set([old, old, old, 1], index);
          pixels[4]!.set([_historyDepth(item.previous, item), 0, 0, 0], index);
        }
      }
      if (item.footprint) {
        pixels[2]!.set([0, temporalBackground, 0, 0], (2 * width + 2) * 4);
        pixels[4]!.set([-1, 0, 0, 0], (2 * width + 2) * 4);
      }
      if (item.invalidCorner) {
        pixels[2]!.set([item.rawDepth ?? 0.5, item.expected, 0, 0], (2 * width + 2) * 4);
        const index =
          item.invalidCorner === 'center'
            ? 2 * width + 2
            : item.invalidCorner === 'right'
              ? 2 * width + 3
              : 3 * width + 2;
        pixels[2]!.set([item.invalidDepth ?? 0.5, -1, 0, 0], index * 4);
        if (item.invalidCorner === 'center') {
          pixels[2]!.set([0.75, item.expected, 0, 0], (2 * width + 3) * 4);
        }
      }
      if (item.previousCorner !== undefined) {
        pixels[4]!.set([_historyDepth(item.previousCorner, item), 0, 0, 0], (2 * width + 3) * 4);
      }
      if (item.currentCornerDepth !== undefined) {
        pixels[2]!.set([item.currentCornerDepth, item.currentCornerDepth, 0, 0], (2 * width + 3) * 4);
      }
      if (item.glassNeighborOnly) {
        pixels[1]!.set([3, 0, 0, 0], (2 * width + 3) * 4);
      }
      if (item.cornerMotionPixels !== undefined) {
        pixels[1]!.set([item.cornerMotionPixels / width, 0, 0, 0], (2 * width + 3) * 4);
      }
      for (let index = 0; index < 5; index++) {
        device.queue.writeTexture(
          { texture: textures[index]! },
          pixels[index]!,
          { bytesPerRow: width * 16 },
          [width, height]
        );
      }
      const before = backend.frameSubmissionSerial;
      const encoder = backend.beginFrame();
      try {
        passes[0]!.encode(encoder);
        encoder.copyTextureToBuffer(
          { texture: history.frames[0].color.texture },
          { buffer: read, bytesPerRow: 256 },
          [width, height]
        );
        encoder.copyTextureToBuffer(
          { texture: history.frames[0].depth.texture },
          { buffer: read, bytesPerRow: 256, offset: 256 * height },
          [width, height]
        );
        backend.endFrame();
      } catch (error) {
        if (backend.frameActive) {
          backend.abortFrame();
        }
        throw error;
      }
      const actual = await _read(read, height);
      const expectedRawDepth = item.fixedGlass
        ? 0.25
        : item.glass || item.glassNeighborOnly
          ? -0.25
          : item.footprint || item.background
            ? -1
            : (item.rawDepth ?? raw);
      results.push({
        name: item.name,
        original: results.length < originalCases.length,
        expected: item.result,
        ...actual,
        expectedRawDepth,
        submitDelta: backend.frameSubmissionSerial - before,
      });
    }
    backend.releaseBufferResource(read);
    read = undefined;
    // Independent fixed-input factory stability:real Worker rAF/canvas submit remains active;this is not ordinary TAA quality/performance acceptance.
    let role: 0 | 1 = 0;
    backend.setFrameInspection({
      /** Exercise both prepared roles in the original Scene encoder. */ encode(encoder) {
        passes[role]!.encode(encoder);
      },
      /** No history validity is manufactured by this numeric fixture. */ endFrame() {
        role = role === 0 ? 1 : 0;
      },
    });
    backend.draw();
    const stableBefore = { ...counts };
    const serial = backend.frameSubmissionSerial;
    for (let frame = 0; frame < 24; frame++) {
      await new Promise(requestAnimationFrame);
      backend.draw();
    }
    const stableAfter = { ...counts };
    const stableSerial = backend.frameSubmissionSerial - serial;
    backend.setFrameInspection(undefined);
    const lifetime = await verifyResolveLifetime(backend, passes[0]!, roles[0]!, history.frames[0]);
    const validation = await device.popErrorScope();
    if (validation !== null) {
      errors.push(validation.message);
    }
    for (const pass of passes) {
      pass.destroy();
    }
    passes.length = 0;
    roles.length = 0;
    history.destroy();
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    textures.length = 0;
    return {
      results,
      originalCount: originalCases.length,
      coverageCount: coverageCases.length,
      glassCount: glassCases.length,
      stableBefore,
      stableAfter,
      stableSerial,
      lifetime,
      errors,
      final: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
      },
      adapter: {
        vendor: backend.adapterInfo.vendor,
        architecture: backend.adapterInfo.architecture,
        description: backend.adapterInfo.description,
      },
    };
  } finally {
    backend.setFrameInspection(undefined);
    if (backend.frameActive) {
      backend.abortFrame();
    }
    for (const pass of passes) {
      pass.destroy();
    }
    history.destroy();
    if (read !== undefined) {
      backend.releaseBufferResource(read);
    }
    for (const texture of textures) {
      backend.releaseTextureResource(texture);
    }
    backend.destroy();
  }
}
/** Publish plain measured data only;native objects remain with their sole Worker owner. */
scope.onmessage = async (event: MessageEvent<{ canvas: OffscreenCanvas }>) => {
  try {
    scope.postMessage({ type: 'result', result: await _run(event.data.canvas) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  }
};
