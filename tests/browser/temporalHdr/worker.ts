import { Cartesian3 } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { Camera } from '../../../src/render/scene/Camera.js';
import { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import { TemporalFrameState } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import type { TemporalFrameInput } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import { HdrScenePasses } from '../../../src/render/features/postProcess/hdr/HdrScenePasses.js';
import { sceneTaaStrategy } from '../../../src/render/features/temporalReconstruction/TemporalDisplayResolve.js';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import { CesiumHdrSettings } from '../../../src/render/features/postProcess/hdr/CesiumHdrSettings.js';
import { UnrealSdrSettings } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrSettings.js';
import { EnvironmentConfiguration } from '../../../src/shared/environment/EnvironmentConfiguration.js';
import { AntiAliasingConfiguration } from '../../../src/shared/postProcess/AntiAliasingConfiguration.js';
import { HistoryReadback } from '../temporalHistory/HistoryReadback.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
let finish!: () => void;

/** Use actual HDR plans,geometry history and real Worker presentation for both supported color inputs.
 * @param options Real transferred canvas,supported native HDR profile and temporal toggle.
 * @returns Final zero-resource evidence after the host captures the actual presented pixels.
 * @throws Actual native pipeline,frame,readback or lifetime failure.
 */
async function _run(options: { canvas: OffscreenCanvas; pipeline: 'cesium' | 'unreal'; taa: boolean }) {
  const backend = await WebGPUBackend.create(
    options.canvas,
    { width: 64, height: 32, clearColor: [0.25, 0.5, 1, 1] },
    { r: 0.25, g: 0.5, b: 1, a: 1 }
  );
  const device = backend.device;
  const camera = new Camera(64, 32);
  const source = new SceneColorTarget(backend);
  const pipeline = new PostProcessPipeline(backend);
  const hdr = new HdrConfiguration({
    enabled: true,
    pipeline: options.pipeline,
    unreal: { exposure: { physicalCamera: false, compensation: 0 } },
  });
  const settings = new CesiumHdrSettings();
  const unreal = new UnrealSdrSettings();
  const environment = new EnvironmentConfiguration();
  const configuration = new AntiAliasingConfiguration({ mode: options.taa ? 'taa' : 'off' }).getSnapshot();
  const errors: string[] = [];
  const counts = {
    textures: 0,
    views: 0,
    groups: 0,
    buffers: 0,
    passes: 0,
    resolve: 0,
    lut: 0,
    lutTextures: 0,
    submits: 0,
  };
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const encoder = device.createCommandEncoder.bind(device);
  const submit = device.queue.submit.bind(device.queue);
  device.createTexture = (descriptor) => {
    counts.textures++;
    if (descriptor.label === 'Internal UE SDR packed32-cube LUT') {
      counts.lutTextures++;
    }
    return texture(descriptor);
  };
  backend.createTextureView = (texture, descriptor) => {
    counts.views++;
    return view(texture, descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  device.createCommandEncoder = (descriptor) => {
    const command = encoder(descriptor);
    const begin = command.beginRenderPass.bind(command);
    command.beginRenderPass = (descriptor) => {
      counts.passes++;
      if (descriptor.label?.startsWith('TAA resolve and true raster-depth history')) {
        counts.resolve++;
      }
      if (descriptor.label === 'Internal UE SDR CombineLUTs') {
        counts.lut++;
      }
      return begin(descriptor);
    };
    return command;
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  let geometry: TemporalGeometry | undefined;
  let frame: TemporalFrameState | undefined;
  let passes: HdrScenePasses | undefined;
  let reader: HistoryReadback | undefined;
  let serial = 0;
  let timestamp = 0;
  let capture = false;
  settings.update(hdr.getSnapshot());
  unreal.update(hdr.getSnapshot().unreal);
  const controls = {
    revision: 0,
    lightRevision: 1,
    exposureMultiplier: 1,
    sunExposureMultiplier: 1,
    moonExposureMultiplier: 1,
    skyEnabled: true,
    background: { r: 0, g: 0, b: 0, a: 1 },
  };
  const input: TemporalFrameInput = {
    timestamp: 0,
    configuration,
    exposureEV100: 15,
    inputProfile: options.pipeline,
    inputGamma: 2.2,
    naturalLighting: false,
    lightSnapshot: {
      revision: 1,
      solar: true,
      illuminanceLux: 50000,
      direction: [1, 0, 0],
      color: [1, 1, 1],
      moonIlluminanceLux: 0,
      moonDirection: [0, 1, 0],
      moonPosition: [0, 1, 0],
      moonColor: [0, 0, 0],
    },
    atmosphereConfiguration: environment.getSnapshot().atmosphere,
    celestialRevision: 1,
    sunDirectionWC: Cartesian3.UNIT_X,
    moonDirectionWC: Cartesian3.UNIT_Y,
    moonVisible: false,
  };
  try {
    source.publish(source.prepare({ width: 64, height: 32, format: 'rgba16float' }));
    if (options.taa) {
      geometry = await TemporalGeometry.create(backend, camera);
      frame = new TemporalFrameState(geometry.history);
      backend.setTemporalGeometry(geometry);
    }
    passes = await HdrScenePasses.create({
      backend,
      pipeline,
      source: source.snapshot!,
      depth: undefined,
      resolved: environment.getResolved(),
      view: undefined,
      bodies: { layout: 0, sun: undefined, moon: undefined },
      bloom: undefined,
      settings: settings.getSnapshot(),
      unreal: options.pipeline === 'unreal' ? unreal.snapshot : undefined,
      signal: new AbortController().signal,
      temporal:
        geometry === undefined
          ? undefined
          : { geometry, state: frame!, configuration, strategy: sceneTaaStrategy },
    });
    passes.setPreparedExposure(1, 1, 1);
    const access = passes as unknown as {
      _plan: {
        targets: { textureCount: number; byteLength: number };
        execution: { passes: { name: string }[] };
      };
      _alternatePlan:
        | { targets: { textureCount: number; byteLength: number }; execution: { passes: { name: string }[] } }
        | undefined;
    };
    backend.setFrameEffect({
      get surface() {
        return source.snapshot;
      },
      surfaceClear: { r: 0.25, g: 0.5, b: 1, a: 1 },
      /** Capture real policy before the existing geometry transaction. */ beginFrame(_encoder, inputs) {
        serial = backend.frameSubmissionSerial;
        if (frame !== undefined) {
          input.timestamp = timestamp;
          frame.capture(input, inputs.view!);
        }
      },
      /** CommonHDR->optional TAA->display on the original encoder and real canvas view. */ encode(
        encoder,
        inputs,
        presentation
      ) {
        passes!.encode(encoder, undefined, controls, presentation, false, inputs.view);
        if (capture) {
          reader!.encode(encoder);
        }
      },
      /** Real acceptance settles policy before geometry settles its single history owner. */ endFrame() {
        passes!.endFrame(backend.frameSubmissionSerial !== serial);
      },
    });
    for (let index = 0; index < 3; index++) {
      timestamp = await new Promise<number>(requestAnimationFrame);
      const base = camera.frameView;
      const raster = backend.prepareFrameView(base, timestamp);
      backend.draw([], raster, base);
    }
    const stableBefore = { ...counts };
    const phases = [];
    for (let index = 0; index < 24; index++) {
      timestamp = await new Promise<number>(requestAnimationFrame);
      const base = camera.frameView;
      const raster = backend.prepareFrameView(base, timestamp);
      phases.push(geometry?.history.readIndex);
      backend.draw([], raster, base);
    }
    const stableAfter = { ...counts };
    let historyPixels: number[][] | undefined;
    let historyBytes: number[][] | undefined;
    if (geometry !== undefined) {
      reader = new HistoryReadback(device, geometry.history);
      capture = true;
      timestamp = await new Promise<number>(requestAnimationFrame);
      const base = camera.frameView;
      backend.draw([], backend.prepareFrameView(base, timestamp), base);
      capture = false;
      historyPixels = await reader.read();
      historyBytes = await reader.readBytes();
    }
    const validation = await device.popErrorScope();
    if (validation !== null) {
      errors.push(validation.message);
    }
    const ready = {
      pipeline: options.pipeline,
      taa: options.taa,
      stableBefore,
      stableAfter,
      stableSerial: stableAfter.submits - stableBefore.submits,
      phases,
      historyPixels,
      historyBytes,
      history:
        geometry === undefined
          ? undefined
          : {
              serial: geometry.history.serial,
              valid: geometry.history.valid,
              width: geometry.history.width,
              height: geometry.history.height,
            },
      scratch: {
        primary: access._plan.targets.textureCount,
        alternate: access._alternatePlan?.targets.textureCount ?? 0,
        bytes: access._plan.targets.byteLength + (access._alternatePlan?.targets.byteLength ?? 0),
      },
      planBuildCount: pipeline.planBuildCount,
      errors,
    };
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    scope.postMessage({ type: 'ready', result: ready });
    await done;
    backend.setFrameEffect(undefined);
    passes.destroy();
    passes = undefined;
    reader?.destroy();
    reader = undefined;
    geometry?.destroy();
    geometry = undefined;
    pipeline.destroy();
    source.destroy();
    return {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    };
  } finally {
    backend.setFrameEffect(undefined);
    if (backend.frameActive) {
      backend.abortFrame();
    }
    reader?.destroy();
    passes?.destroy();
    geometry?.destroy();
    pipeline.destroy();
    source.destroy();
    backend.destroy();
  }
}
/** The only pause is a finite test-host screenshot boundary;product frame scheduling is unchanged. */
scope.onmessage = (event) => {
  if (event.data.type === 'finish') {
    finish();
    return;
  }
  void _run(event.data).then(
    (final) => scope.postMessage({ type: 'final', final }),
    (error) =>
      scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) })
  );
};
