import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { Camera } from '../../../src/render/scene/Camera.js';
import { HistoryReadback } from './HistoryReadback.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
/**
 * @private Finite native assertions; no missing feature can be treated as a successful zero-valued result.
 */
function _assert(value: unknown, message: string): void {
  if (!value) {
    throw new Error(message);
  }
}
/**
 * @private Exact comparison for binary-representable raw clear constants,not a copied temporal resolve.
 */
function _equal(actual: readonly number[], expected: readonly number[], message: string): void {
  _assert(
    actual.length === expected.length && actual.every((value, index) => value === expected[index]),
    message + ': ' + JSON.stringify(actual)
  );
}

/** Validate target storage/accepted-submit history using real native pixels and the sole Backend transaction.
 * @param canvas Transferred actual canvas.
 * @returns Native storage/role/retirement evidence. Constant clear producers test target ownership,not full TAA image quality.
 * @throws Any actual GPU,role,pixel,history or lifetime failure.
 */
async function run(canvas: OffscreenCanvas) {
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 16, height: 8, clearColor: [0.2, 0.3, 0.4, 1] },
    { r: 0.2, g: 0.3, b: 0.4, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  const counts = { textures: 0, views: 0, groups: 0, writes: 0, acceptedSubmits: 0 };
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
  const submit = device.queue.submit.bind(device.queue);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (...args: Parameters<WebGPUBackend['createTextureView']>) => {
    counts.views++;
    return view(...args);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  device.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    write(...args);
  };
  device.queue.submit = (buffers) => {
    submit(buffers);
    counts.acceptedSubmits++;
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  let scopeOpen = true;
  const camera = new Camera(16, 8, {
    view: {
      destination: { x: 7378137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
  });
  const history = new TemporalHistory(backend, { width: 16, height: 8 });
  const jitter = new Float64Array([0.01, 0.02]);
  const gates: string[] = [];
  const color = { r: 0.125, g: 0.25, b: 0.5, a: 1 };
  const frames = history.frames;
  const motion = history.motion;
  const surface = history.surface;
  const inputPass: GPURenderPassDescriptor = {
    label: 'Test-only actual temporal input storage',
    colorAttachments: [
      {
        view: motion.view,
        clearValue: { r: 0.25, g: -0.125, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
      { view: surface.view, clearValue: { r: 0.75, g: -1, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
    ],
  };
  const passes = frames.map(
    (frame) =>
      ({
        label: 'Test-only temporal color/depth storage',
        colorAttachments: [
          { view: frame.color.view, clearValue: color, loadOp: 'clear', storeOp: 'store' },
          {
            view: frame.depth.view,
            clearValue: { r: 0.5, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      }) satisfies GPURenderPassDescriptor
  );
  let reader: HistoryReadback | undefined;
  let retire = false;
  let beforeSettle = 0;
  backend.setFrameInspection({
    /** Finite clear producers/copies stay inside the original frame encoder and do not stand in for geometry/resolve. */ encode(
      encoder
    ) {
      encoder.beginRenderPass(inputPass).end();
      encoder.beginRenderPass(passes[history.readIndex === 0 ? 1 : 0]!).end();
      reader?.encode(encoder);
      if (retire) {
        history.destroy();
        beforeSettle = backend.textureCount;
      }
    },
    /** Only actual Backend serial advancement can commit the opened history transaction. */ endFrame(
      submitted
    ) {
      history.settleFrame(submitted);
    },
  });
  /** Open one actual frame contribution; a failed native submission is preserved by both original ledgers. */
  function render(timestamp: number, exposure = 15) {
    const serial = backend.frameSubmissionSerial;
    history.beginFrame(camera.frameView, jitter, timestamp, exposure, 1, undefined);
    backend.draw([], camera.frameView);
    _assert(backend.frameSubmissionSerial === serial + 1, 'Missing original Backend submit');
  }
  /** Read the original six targets after this same accepted frame,without another submit or presentation bypass. */
  async function capture(timestamp: number, exposure = 15) {
    reader = new HistoryReadback(device, history);
    try {
      render(timestamp, exposure);
      return await reader.read();
    } finally {
      reader.destroy();
      reader = undefined;
    }
  }
  const report: { [key: string]: unknown } = {};
  try {
    const info = backend.adapterInfo;
    _assert(
      info.vendor.length > 0 &&
        !/swiftshader|llvmpipe|software|warp/i.test(info.vendor + ' ' + info.description),
      'Native hardware evidence unavailable'
    );
    report.adapter = { vendor: info.vendor, architecture: info.architecture, description: info.description };
    report.formats = [
      motion,
      surface,
      frames[0].color,
      frames[0].depth,
      frames[1].color,
      frames[1].depth,
    ].map((target) => target.format);
    report.byteLength = history.byteLength;
    const first = await capture(10);
    _equal(first[0]!, [0.25, -0.125], 'Motion storage');
    _equal(first[1]!, [0.75, -1], 'True-surface storage');
    _equal(first[4]!, [0.125, 0.25, 0.5, 1], 'First accepted color');
    _equal(first[5]!, [0.5], 'First accepted depth');
    _assert(
      history.readIndex === 1 && history.serial === 1 && history.valid,
      'First frame did not rotate the accepted role'
    );
    gates.push('six-original-formats-and-real-native-color-motion-surface-depth');
    report.first = first;
    const previousHigh = Array.from(history.previousCameraHigh);
    const previousLow = Array.from(history.previousCameraLow);
    const accepted = device.queue.submit;
    const previousSerial = backend.frameSubmissionSerial;
    camera.moveRight(123);
    color.r = 0.75;
    color.g = 0.5;
    color.b = 0.25;
    device.queue.submit = () => {
      throw new Error('intentional temporal history queue rejection');
    };
    let rejected = false;
    try {
      render(20, 10);
    } catch {
      rejected = true;
    } finally {
      device.queue.submit = accepted;
    }
    _assert(
      rejected &&
        !backend.frameActive &&
        backend.frameSubmissionSerial === previousSerial &&
        history.readIndex === 1 &&
        history.serial === 1,
      'Rejected submission advanced roles or left frame open'
    );
    _equal(Array.from(history.previousCameraHigh), previousHigh, 'Rejected high');
    _equal(Array.from(history.previousCameraLow), previousLow, 'Rejected low');
    _assert(
      history.previousTimestamp === 10 && history.previousExposureEV100 === 15,
      'Rejected metadata published'
    );
    gates.push('rejected-native-submit-keeps-roles-camera-halves-time-exposure');
    const retry = await capture(20, 10);
    _equal(retry[2]!, [0.75, 0.5, 0.25, 1], 'Accepted retry color');
    _equal(retry[4]!, [0.125, 0.25, 0.5, 1], 'Retained previous role color');
    _assert(history.readIndex === 0 && history.serial === 2, 'Accepted retry did not rotate once');
    _equal(
      Array.from(history.previousCameraLow),
      Array.from(camera.frameView.positionLow),
      'Accepted actual Camera halves'
    );
    gates.push('retry-publishes-write-role-without-overwriting-predecessor');
    report.retry = retry;
    const nativeEnd = backend.endNativeFrame.bind(backend);
    const serial = backend.frameSubmissionSerial;
    camera.moveRight(0.01);
    backend.endNativeFrame = () => {
      nativeEnd();
      throw new Error('intentional temporal post-acceptance observer failure');
    };
    let observerFailed = false;
    try {
      render(30);
    } catch {
      observerFailed = true;
    } finally {
      backend.endNativeFrame = nativeEnd;
    }
    _assert(
      observerFailed &&
        backend.frameSubmissionSerial === serial + 1 &&
        history.serial === 3 &&
        history.readIndex === 1 &&
        !backend.frameActive,
      'Observer error revoked an accepted history'
    );
    _equal(
      Array.from(history.previousCameraLow),
      Array.from(camera.frameView.positionLow),
      'Observer accepted Camera'
    );
    gates.push('post-acceptance-observer-failure-still-commits-history');
    const live = {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    };
    const createView = backend.createTextureView;
    let index = 0;
    backend.createTextureView = (...args) => {
      if (++index === 3) {
        throw new Error('intentional temporal partial view failure');
      }
      return createView(...args);
    };
    let partial = false;
    try {
      new TemporalHistory(backend, { width: 17, height: 9 });
    } catch {
      partial = true;
    } finally {
      backend.createTextureView = createView;
    }
    _assert(
      partial &&
        backend.textureCount === live.textures &&
        backend.bufferCount === live.buffers &&
        backend.resources.resourceCount === live.registry,
      'Partial native target failure leaked'
    );
    _assert(history.frames === frames && history.valid, 'Partial independent history replaced current roles');
    gates.push('partial-native-history-view-failure-preserves-existing-owner');
    const stableBefore = { ...counts };
    for (let i = 0; i < 20; i++) {
      render(40 + i * 16);
    }
    const stableAfter = { ...counts };
    for (const field of ['textures', 'views', 'groups', 'writes'] as const) {
      _assert(stableBefore[field] === stableAfter[field], 'Stable frame created ' + field);
    }
    _assert(
      stableAfter.acceptedSubmits - stableBefore.acceptedSubmits === 20,
      'Static Scene reused old frames'
    );
    _assert(
      history.frames === frames && history.motion === motion && history.surface === surface,
      'Stable physical targets changed'
    );
    gates.push('twenty-real-stable-submits-no-owned-gpu-creation-or-upload');
    report.stable = { before: stableBefore, after: stableAfter, historySerial: history.serial };
    retire = true;
    const retired = await capture(400);
    _equal(retired[history.readIndex === 0 ? 4 : 2]!, [0.75, 0.5, 0.25, 1], 'Encoder-safe retired color');
    _assert(
      beforeSettle === 6 && backend.textureCount === 0 && !history.valid,
      'Parents retired before encoder settlement or history revived'
    );
    gates.push('in-frame-retirement-preserves-native-encoded-pixels-and-retires-after-submit');
    report.retired = retired;
    report.beforeSettle = beforeSettle;
    backend.setFrameInspection(undefined);
    const validation = await device.popErrorScope();
    scopeOpen = false;
    _assert(validation === null, 'WebGPU validation: ' + validation?.message);
    _assert(errors.length === 0, errors.join('\n'));
    report.final = {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    };
    _assert(
      backend.textureCount === 0 && backend.bufferCount === 0 && backend.resources.resourceCount === 0,
      'Native history resources remain'
    );
    report.gates = gates;
    report.counts = { ...counts };
    report.errors = errors;
    return report;
  } finally {
    backend.setFrameInspection(undefined);
    reader?.destroy();
    history.destroy();
    if (scopeOpen) {
      const validation = await device.popErrorScope();
      if (validation !== null) {
        errors.push(validation.message);
      }
    }
    backend.destroy();
  }
}
/** Deliver actual native test evidence or a preserved concrete error; no GPU adapter object crosses the port. */
scope.onmessage = async (event: MessageEvent<{ canvas: OffscreenCanvas }>): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.canvas) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  }
};
