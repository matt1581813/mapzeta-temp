// Assertion provenance: artifacts/migration/mrtInspection/reference/manifest.json.
import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { Camera } from '../../../src/render/scene/Camera.js';
import { GBufferDebugStage } from '../../../src/render/features/gbufferDebug/GBufferDebugStage.js';
import { MrtReadback } from './MrtReadback.js';
import { testMrtOperations } from './mrtOperations.js';
import { testMrtLifecycle } from './mrtLifecycle.js';
import { testPassAttachmentIsolation } from './passAttachmentIsolation.js';
import type { PreparedDrawBindings } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';

export interface StageAccess {
  readonly _view: {
    readonly currentMatrix: Matrix4;
    readonly previousMatrix: Matrix4;
    readonly committedCameraHigh: number[];
    readonly committedCameraLow: number[];
  };
  readonly _mrtPipeline: PipelineHandle<GPURenderPipeline>;
  readonly _geometry: PreparedDrawBindings;
  readonly _vertex: GPUBuffer;
}
export interface MrtFixture {
  readonly backend: WebGPUBackend;
  readonly camera: Camera;
  readonly model: Matrix4;
  readonly stage: GBufferDebugStage;
  readonly canvas: OffscreenCanvas;
  render(): void;
  capture(): Promise<{ bytes: number[]; center: number[] }[]>;
}
/**
 * @private Original boolean assertion, without skipping unsupported MRT devices.
 */
function _assert(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}
/**
 * @private Preserve the original per-field numerical error budget.
 */
function _near(value: number, expected: number, tolerance: number): void {
  _assert(
    Math.abs(value - expected) <= tolerance,
    `${value} differs from ${expected} by more than ${tolerance}`
  );
}
/**
 * @private Build the original full Float64 projection oracle independently of the product's high/low uniform ABI.
 */
function _matrix(f: MrtFixture): Matrix4 {
  return Matrix4.multiply(f.camera.frameView.viewProjection, f.model, new Matrix4());
}
/**
 * @private Original independent plane center reprojection; CPU doubles never borrow product motion output as an oracle.
 */
function _motion(previous: Matrix4, current: Matrix4, width: number, height: number): number[] {
  const u = (2 * (Math.floor(width / 2) + 0.5)) / width - 1;
  const v = 1 - (2 * (Math.floor(height / 2) + 0.5)) / height;
  const a = current[0]! - u * current[3]!;
  const b = current[4]! - u * current[7]!;
  const c = current[1]! - v * current[3]!;
  const d = current[5]! - v * current[7]!;
  const e = u * current[15]! - current[12]!;
  const f = v * current[15]! - current[13]!;
  const x = (e * d - b * f) / (a * d - b * c);
  const y = (a * f - e * c) / (a * d - b * c);
  const w = previous[3]! * x + previous[7]! * y + previous[15]!;
  return [
    ((previous[0]! * x + previous[4]! * y + previous[12]!) / w - u) * 0.5,
    (v - (previous[1]! * x + previous[5]! * y + previous[13]!) / w) * 0.5,
  ];
}
/**
 * @private Original actual presentation center read, with no extra queue submission or altered canvas usage.
 */
async function _display(f: MrtFixture): Promise<number[]> {
  f.render();
  const image = await createImageBitmap(await f.canvas.convertToBlob());
  const scratch = new OffscreenCanvas(f.canvas.width, f.canvas.height);
  const ctx = scratch.getContext('2d')!;
  ctx.drawImage(image, 0, 0);
  image.close();
  return Array.from(
    ctx.getImageData(Math.floor(scratch.width / 2), Math.floor(scratch.height / 2), 1, 1).data
  );
}

/** Run the original material-plane assertions through real MapZeta Camera,Backend,uniforms,bindings and submit/discard.
 * @param canvas Actual OffscreenCanvas transferred by the test page.
 * @returns Named numerical/pixel/lifecycle evidence and native identity; this small fixture is not performance acceptance.
 * @throws Actual shader,numeric,WebGPU,submission or resource failure,retaining it in the runner.
 */
export async function runMaterialInspectionGate(canvas: OffscreenCanvas) {
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 96, height: 64, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  const counts = { textures: 0, views: 0, groups: 0, pipelines: 0, submits: 0, writes: 0 };
  const nativeTexture = device.createTexture.bind(device);
  const nativeGroup = device.createBindGroup.bind(device);
  const nativePipeline = device.createRenderPipelineAsync.bind(device);
  const nativeSubmit = device.queue.submit.bind(device.queue);
  const nativeWrite = device.queue.writeBuffer.bind(device.queue);
  const nativeView = backend.createTextureView.bind(backend);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return nativeTexture(descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return nativeGroup(descriptor);
  };
  device.createRenderPipelineAsync = (descriptor) => {
    counts.pipelines++;
    return nativePipeline(descriptor);
  };
  device.queue.submit = (buffers) => {
    counts.submits++;
    nativeSubmit(buffers);
  };
  device.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    nativeWrite(...args);
  };
  backend.createTextureView = (...args: Parameters<WebGPUBackend['createTextureView']>) => {
    counts.views++;
    return nativeView(...args);
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  const camera = new Camera(96, 64, {
    view: {
      destination: { x: 7378137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
    projection: { kind: 'perspective', fov: Math.PI / 3, near: 100, far: 4000000 },
  });
  const model = FixedFrameTransforms.eastNorthUpToFixedFrame(new Cartesian3(6378137, 0, 0));
  Matrix4.multiplyByUniformScale(model, 300000, model);
  const stage = new GBufferDebugStage(backend, model);
  const access = stage as unknown as StageAccess;
  const gates: string[] = [];
  let lastEncoder: GPUCommandEncoder | undefined;
  const begin = backend.beginFrame.bind(backend);
  backend.beginFrame = () => {
    lastEncoder = begin();
    return lastEncoder;
  };
  const f: MrtFixture = {
    backend,
    camera,
    model,
    stage,
    canvas,
    render() {
      const serial = backend.frameSubmissionSerial;
      backend.draw([], camera.frameView);
      _assert(backend.frameSubmissionSerial === serial + 1, 'Expected exactly one original Scene submission');
    },
    async capture() {
      const reader = new MrtReadback(backend, stage.gBuffer.prepared ?? stage.gBuffer.snapshot!);
      const end = backend.endFrame.bind(backend);
      backend.endFrame = () => {
        reader.encode(lastEncoder!);
        end();
      };
      try {
        f.render();
        return await reader.read();
      } finally {
        backend.endFrame = end;
        reader.destroy();
      }
    },
  };
  let baseline: unknown;
  let forwardPixel: unknown;
  let mrtPixel: unknown;
  let stable: unknown;
  let operationGates: unknown;
  let passIsolation: unknown;
  try {
    const info = backend.adapterInfo;
    _assert(
      info.vendor.length > 0 &&
        !/swiftshader|software|llvmpipe|warp/i.test(info.vendor + ' ' + info.description),
      'Native hardware evidence unavailable'
    );
    await stage.prepare(96, 64);
    backend.setFrameInspection(stage);
    stage.setMode('mrt');
    let pixels = await f.capture();
    const expected = [0.18, 0.4, 0.7].map((v) => 1.055 * v ** (1 / 2.4) - 0.055);
    expected.push(0.6);
    for (let i = 0; i < 4; i++) {
      _near(pixels[0]!.center[i]!, expected[i]!, 1 / 255);
    }
    for (const value of pixels[1]!.center) {
      _near(value, 1 / 3, 0.0003);
    }
    for (let i = 0; i < 4; i++) {
      _near(pixels[2]!.center[i]!, [0.25, 0.5, 0.04, 7 / 255][i]!, 1 / 255);
    }
    _near(pixels[2]!.center[3]! * 255, 7, 0);
    for (let i = 0; i < 4; i++) {
      _near(pixels[3]!.center[i]!, [0.1, 0.2, 0.3, 0][i]!, 0.0003);
    }
    _near(pixels[4]!.center[0]!, 0, 0);
    _near(pixels[4]!.center[1]!, 0, 0);
    _assert(pixels[5]!.center[0]! > 0 && pixels[5]!.center[0]! < 1, 'Perspective depth not rendered');
    baseline = pixels.map((p) => p.center);
    gates.push('five-target-values-srgb-material-id-depth-first-frame-zero-motion');
    const previous = _matrix(f);
    camera.moveRight(20000);
    pixels = await f.capture();
    const current = _matrix(f);
    const expectedX = (previous[12]! / previous[15]! - current[12]! / current[15]!) * 0.5;
    _near(pixels[4]!.center[0]!, expectedX, 0.00008);
    _assert(pixels[4]!.center[0]! > 0, 'Right camera motion needs positive previous-current X');
    camera.moveRight(-40000);
    pixels = await f.capture();
    _assert(pixels[4]!.center[0]! < 0, 'Left camera motion needs negative X');
    pixels = await f.capture();
    _near(pixels[4]!.center[0]!, 0, 0);
    _near(pixels[4]!.center[1]!, 0, 0);
    gates.push('perspective-motion-positive-negative-static-numeric');
    const committed = Matrix4.clone(access._view.previousMatrix);
    const committedHigh = [...access._view.committedCameraHigh];
    const committedLow = [...access._view.committedCameraLow];
    const submit = device.queue.submit;
    camera.moveRight(10000);
    device.queue.submit = () => {
      throw new Error('MRT intentional pre-submit failure');
    };
    let rejected = false;
    try {
      f.render();
    } catch {
      rejected = true;
    } finally {
      device.queue.submit = submit;
    }
    _assert(
      rejected &&
        Matrix4.equals(committed, access._view.previousMatrix) &&
        committedHigh.every((v, i) => v === access._view.committedCameraHigh[i]) &&
        committedLow.every((v, i) => v === access._view.committedCameraLow[i]) &&
        !backend.frameActive,
      'Aborted frame advanced motion history or stranded frame'
    );
    pixels = await f.capture();
    _assert(pixels[4]!.center[0]! > 0, 'Retry lost the last submitted transform');
    gates.push('abort-does-not-advance-motion-history');
    camera.setView({
      destination: { x: 7378137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    });
    camera.setProjection({ kind: 'orthographic', width: 1200000, near: 100, far: 4000000 });
    pixels = await f.capture();
    _near(pixels[4]!.center[0]!, 0, 0);
    _near(pixels[5]!.center[0]!, 1 - (1000000 - 100) / (4000000 - 100), 0.00001);
    const orthoPrevious = _matrix(f);
    camera.moveRight(12000);
    pixels = await f.capture();
    const motion = _motion(orthoPrevious, _matrix(f), 96, 64);
    _near(pixels[4]!.center[0]!, motion[0]!, 0.00002);
    _near(pixels[4]!.center[1]!, motion[1]!, 0.00002);
    gates.push('orthographic-depth-motion-and-projection-reset');
    const snapshot = stage.gBuffer.snapshot!;
    const before = { ...counts };
    for (let i = 0; i < 12; i++) {
      stage.setMode(i % 2 === 0 ? 'forward' : 'mrt', i % 6);
      f.render();
    }
    _assert(stage.gBuffer.snapshot === snapshot, 'Stable extent replaced GBuffer');
    _assert(
      counts.textures === before.textures &&
        counts.views === before.views &&
        counts.groups === before.groups &&
        counts.pipelines === before.pipelines,
      'Mode switch rebuilt structural GPU resources'
    );
    for (let i = 0; i < 6; i++) {
      _assert(
        stage.gBuffer.snapshot!.textures[i]!.view === snapshot.textures[i]!.view,
        'GBuffer view changed'
      );
    }
    gates.push('twelve-forward-mrt-channel-switches-no-target-binding-pipeline-rebuild');
    await stage.prepare(80, 80);
    _assert(stage.gBuffer.snapshot === snapshot, 'Resize published before next frame');
    backend.applyResize(80, 80);
    camera.resize(80, 80, 1);
    stage.setMode('mrt');
    pixels = await f.capture();
    _assert(
      stage.gBuffer.snapshot!.width === 80 && stage.gBuffer.snapshot!.textures.length === 6,
      'Resize not atomic'
    );
    _near(pixels[4]!.center[0]!, 0, 0);
    gates.push('resize-atomic-six-textures-motion-reset');
    const preserved = stage.gBuffer.snapshot;
    const resourceCount = backend.resources.resourceCount;
    const allocate = backend.createTextureResource;
    let created = 0;
    backend.createTextureResource = function (options) {
      if (++created === 3) {
        throw new Error('MRT intentional partial allocation failure');
      }
      return allocate.call(this, options);
    };
    let resizeRejected = false;
    try {
      await stage.prepare(81, 81);
    } catch {
      resizeRejected = true;
    } finally {
      backend.createTextureResource = allocate;
    }
    _assert(
      resizeRejected && stage.gBuffer.snapshot === preserved && stage.gBuffer.prepared === undefined,
      'Failed resize published partial group'
    );
    _assert(backend.resources.resourceCount === resourceCount, 'Failed resize leaked textures');
    pixels = await f.capture();
    _near(pixels[0]!.center[0]!, (baseline as number[][])[0]![0]!, 0);
    gates.push('failed-partial-resize-keeps-old-group-and-releases-candidate');
    stage.setMode('forward');
    forwardPixel = await _display(f);
    stage.setMode('mrt', 0);
    mrtPixel = await _display(f);
    _assert(
      (forwardPixel as number[])[0]! > 100 &&
        (forwardPixel as number[]).every((value, i) => Math.abs(value - (mrtPixel as number[])[i]!) <= 1),
      'Forward/MRT display differs'
    );
    gates.push('forward-mrt-base-display-pixel-equivalence');
    operationGates = await testMrtOperations(f);
    gates.push(...(operationGates as string[]));
    const isolation = await testPassAttachmentIsolation(f);
    passIsolation = isolation;
    gates.push(...isolation.gates);
    gates.push(...(await testMrtLifecycle(f)));
    stage.setMode('forward');
    f.render();
    camera.moveRight(8000);
    stage.setMode('mrt');
    device.queue.submit = () => {
      throw new Error('MRT intentional path-change submission failure');
    };
    try {
      f.render();
    } catch {
    } finally {
      device.queue.submit = submit;
    }
    pixels = await f.capture();
    _near(pixels[4]!.center[0]!, 0, 0);
    _near(pixels[4]!.center[1]!, 0, 0);
    gates.push('mode-change-discard-retry-zero-motion');
    camera.moveRight(4000);
    const nativeEnd = backend.endNativeFrame.bind(backend);
    const serialBefore = backend.frameSubmissionSerial;
    backend.endNativeFrame = () => {
      nativeEnd();
      throw new Error('MRT intentional post-acceptance observer failure');
    };
    let observerFailed = false;
    try {
      f.render();
    } catch {
      observerFailed = true;
    } finally {
      backend.endNativeFrame = nativeEnd;
    }
    _assert(
      observerFailed && backend.frameSubmissionSerial === serialBefore + 1 && !backend.frameActive,
      'Accepted frame was discarded after an observer failure'
    );
    pixels = await f.capture();
    _near(pixels[4]!.center[0]!, 0, 0);
    _near(pixels[4]!.center[1]!, 0, 0);
    gates.push('accepted-submit-commits-history-despite-observer-error');
    const stableBefore = { ...counts };
    for (let i = 0; i < 24; i++) {
      f.render();
    }
    stable = {
      before: stableBefore,
      after: { ...counts },
      snapshotSame: stage.gBuffer.snapshot === preserved,
    };
    _assert(
      counts.textures === stableBefore.textures &&
        counts.groups === stableBefore.groups &&
        counts.views === stableBefore.views &&
        counts.pipelines === stableBefore.pipelines,
      'Stable frame allocated GPU structure'
    );
    _assert(counts.submits === stableBefore.submits + 24, 'Static frame reused old presentation');
    gates.push('twenty-four-stable-real-submits-no-structural-allocation');
    const validation = await device.popErrorScope();
    _assert(validation === null, `WebGPU validation failed: ${validation?.message}`);
    _assert(errors.length === 0, errors.join('\n'));
  } finally {
    backend.setFrameInspection(undefined);
    stage.destroy();
  }
  const resources = {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
  _assert(
    resources.textures === 0 && resources.buffers === 0 && resources.registry === 0,
    'Inspection leaked owned GPU parents'
  );
  const info = backend.adapterInfo;
  const limits = {
    maxColorAttachments: device.limits.maxColorAttachments,
    maxColorAttachmentBytesPerSample: device.limits.maxColorAttachmentBytesPerSample,
  };
  backend.destroy();
  return {
    gates,
    baseline,
    forwardPixel,
    mrtPixel,
    stable,
    resources,
    counts,
    errors,
    limits,
    passIsolation,
    adapter: { vendor: info.vendor, architecture: info.architecture, description: info.description },
  };
}
