import { Cartesian3, Ellipsoid } from '@cesium/core';
import { WebGPUBackend } from '../../../../src/render/gpu/WebGPUBackend.ts';
import { Camera } from '../../../../src/render/scene/Camera.ts';
import AtmosphereConfiguration from '../../../../src/shared/environment/AtmosphereConfiguration.ts';
import { AtmosphereMedium } from '../../../../src/render/features/environment/atmosphere/AtmosphereMedium.ts';
import { CloudAtmosphereInputs } from '../../../../src/render/features/volume/clouds/CloudAtmosphereInputs.ts';
import { CloudTextureSet } from '../../../../src/render/features/volume/clouds/CloudTextureSet.ts';
import { CloudScenePass } from '../../../../src/render/features/volume/clouds/CloudScenePass.ts';
import { CloudTemporalResolve } from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import { CloudTemporalResolve as BaselineResolve } from 'cloud-spatial-baseline-resolve';
import { captureCloudParameters } from '../../../../src/render/features/volume/clouds/CloudParameters.ts';
import { captureCloudRadianceParameters } from '../../../../src/render/features/volume/clouds/CloudRadianceParameters.ts';
import { loadPayload } from '../../cloudWgslFoundation/loadPayload.mjs';
import { fixture, light, poses, cloudOptions } from '../../../fixtures/cloudTemporal/scenarios.mjs';
import { numericCases, visualCases } from '../../../fixtures/cloudTemporal/spatialCurrent/cases.mjs';
import { spatialCases, tinyCases } from '../../../fixtures/cloudTemporal/spatialCurrent/controls.mjs';
import { TemporalSurface } from '../temporal/TemporalSurface.mjs';
import { GeometryProbe } from '../temporal/GeometryProbe.mjs';
import { VarianceProbe } from '../temporal/VarianceProbe.mjs';
import { ResolveFragmentControls, fragmentControlCases } from '../temporal/ResolveFragmentControls.mjs';
import { fixtureLedger, cleanupFixture } from '../temporal/fixtureAssertions.mjs';
import { createFixtureFailure } from '../temporal/fixtureResult.mjs';
import { QualityCapture } from '../quality/QualityCapture.mjs';
import { AlphaFragmentControls, alphaFragmentCases } from '../alphaHistory/AlphaFragmentControls.mjs';
import { SpatialFragmentControls } from './SpatialFragmentControls.mjs';

let acknowledge;
async function artifact(name, data, layout, meta) {
  const done = new Promise(resolve => { acknowledge = resolve; });
  self.postMessage({ type: 'qualityArtifact', name, data, layout, meta }, [data]);
  await done;
}

async function run(canvas) {
  const b = await WebGPUBackend.create(canvas, { width: 16, height: 16, clearColor: [0, 0, 0, 1] }, { r: 0, g: 0, b: 0, a: 1 });
  const counts = { textures: 0, buffers: 0, views: 0, groups: 0, pipelines: 0, submits: 0, passes: 0, waits: 0, liveTextures: 0, liveBuffers: 0 };
  const initial = fixtureLedger(b, counts), medium = new AtmosphereMedium(b), camera = new Camera(16, 16), owners = [], results = [], errors = [];
  const radii = Ellipsoid.WGS84.radii, parameters = captureCloudParameters(cloudOptions), radiance = captureCloudRadianceParameters();
  const d = b.device, methods = {};
  let failRepair = false, observerFault = false, injectedRepairOrdinal;
  for (const name of ['createTexture', 'createBuffer', 'createBindGroup', 'createRenderPipelineAsync', 'createCommandEncoder']) methods[name] = d[name].bind(d);
  for (const [method, key, live] of [['createTexture', 'textures', 'liveTextures'], ['createBuffer', 'buffers', 'liveBuffers']]) {
    d[method] = descriptor => {
      counts[key]++; counts[live]++; const resource = methods[method](descriptor), destroy = resource.destroy.bind(resource); let retired = false;
      resource.destroy = () => { destroy(); if (!retired) { retired = true; counts[live]--; } };
      if (method === 'createTexture') { const create = resource.createView.bind(resource); resource.createView = descriptor => { counts.views++; return create(descriptor); }; }
      return resource;
    };
  }
  d.createBindGroup = descriptor => { counts.groups++; return methods.createBindGroup(descriptor); };
  d.createRenderPipelineAsync = descriptor => { counts.pipelines++; return methods.createRenderPipelineAsync(descriptor); };
  const submit = d.queue.submit.bind(d.queue), wait = d.queue.onSubmittedWorkDone.bind(d.queue);
  d.queue.submit = commands => { counts.submits++; return submit(commands); };
  d.queue.onSubmittedWorkDone = () => { counts.waits++; return wait(); };
  d.createCommandEncoder = descriptor => {
    const encoder = methods.createCommandEncoder(descriptor), begin = encoder.beginRenderPass.bind(encoder);
    let repairPass = 0;
    encoder.beginRenderPass = options => {
      counts.passes++; const pass = begin(options);
      if (options.label === 'Cloud temporal target-ray repair') repairPass++;
      if (failRepair && options.label === 'Cloud temporal target-ray repair' && options.colorAttachments[0].view === current.candidate.output.color.view) { pass.draw = () => { failRepair = false; injectedRepairOrdinal = repairPass; throw new Error('Injected candidate repair draw failure by output identity'); }; }
      return pass;
    };
    return encoder;
  };
  d.addEventListener('uncapturederror', event => errors.push(event.error.message));
  const deviceLimits = Object.fromEntries(['maxBindGroups', 'maxSampledTexturesPerShaderStage', 'maxSamplersPerShaderStage', 'maxUniformBuffersPerShaderStage', 'maxColorAttachments', 'maxColorAttachmentBytesPerSample'].map(name => [name, d.limits[name]]));
  let atmosphere, textures, scene, current, payload, variance, fragment, alphaControls, spatialControls, primaryFailure, cleanup, report, capturing = false;
  async function frame() { await new Promise(requestAnimationFrame); b.draw([], camera.frameView); }
  async function preparation(inspection) { b.setFrameInspection(inspection); try { await frame(); } finally { b.clearFrameInspection(inspection); } }
  async function owner(width, height, signal) {
    const surface = await TemporalSurface.create(b, width, height); let candidate, baseline, capture, geometry;
    try {
      baseline = await BaselineResolve.create(b, scene, { ...surface, signal });
      candidate = await CloudTemporalResolve.create(b, scene, { ...surface, signal });
      capture = await QualityCapture.create(b, scene, surface, candidate, baseline, payload.stbn);
      if (width < 32) geometry = await GeometryProbe.create(b, surface, candidate);
      const result = { surface, candidate, baseline, capture, geometry }; owners.push(result); return result;
    } catch (error) { geometry?.destroy(); capture?.destroy(); candidate?.destroy(); baseline?.destroy(); surface.destroy(); throw error; }
  }
  function pose(item) {
    const p = poses.find(value => value.name === item.pose), shift = item.translation ?? [0, 0, 0];
    camera.setProjection(item.orthographic ? { kind: 'orthographic', width: 400, near: 1, far: 1025 } : { kind: 'perspective', fov: p.fov ?? .8, near: 1, far: 1e8 });
    camera.setView({ destination: new Cartesian3(p.position[0] * radii.x / fixture.radius + shift[0], p.position[1] * radii.y / fixture.radius + shift[1], p.position[2] * radii.z / fixture.radius + shift[2]), orientation: { direction: new Cartesian3(...p.direction), up: new Cartesian3(...p.up) } });
  }
  const effect = {
    surface: undefined,
    beginFrame(encoder, inputs) { scene.beginFrame(inputs.view, light); current.baseline.beginFrame(inputs.view); current.candidate.beginFrame(inputs.view); scene.encodeShadows(encoder); },
    encode(encoder, inputs) {
      current.surface.encode(encoder); current.baseline.encode(encoder); current.candidate.encode(encoder);
      if (capturing) { current.capture.encode(encoder, inputs.view); current.geometry?.encode(encoder); }
    },
    endFrame() { scene.endFrame(); current.baseline.settle(); current.candidate.settle(); if (observerFault) { observerFault = false; throw new Error('Injected accepted observer failure'); } },
  };
  try {
    const configuration = new AtmosphereConfiguration(); configuration.update({ enabled: true, quality: 'standard' }); medium.request(configuration.getResolved()); await medium.prepare();
    for (let index = 0; index < 128 && !medium.scheduler.active; index++) await preparation({ encode(encoder) { medium.beginFrame(() => true); medium.encode(encoder); }, endFrame() { medium.endFrame(); } });
    if (!medium.scheduler.active) throw new Error('Atmosphere preparation incomplete');
    atmosphere = await CloudAtmosphereInputs.prepare(b, medium);
    for (let index = 0; index < 16; index++) await preparation({ encode(encoder) { atmosphere.beginFrame(() => true); atmosphere.encode(encoder); }, endFrame() { atmosphere.endFrame(); } });
    payload = await loadPayload();
    textures = await CloudTextureSet.create(b, { ...payload, shape: { data: payload.shape, width: 128, height: 128, depth: 128 }, detail: { data: payload.detail, width: 32, height: 32, depth: 32 }, stbn: { data: payload.stbn, width: 128, height: 128, depth: 64 } }); payload.weather.close(); payload.turbulence.close();
    await preparation({ encode(encoder) { textures.encodeMipmaps(encoder); }, endFrame(accepted) { textures.settlePreparation(accepted); } });
    scene = await CloudScenePass.create({ backend: b, textures, atmosphere, ellipsoidRadii: radii, parameters, radiance, shadow: { resolution: 32, cascadeCount: 3, rangeECMeters: 40000, splitLambda: .5 } });
    current = await owner(16, 16); variance = await VarianceProbe.create(b, current.candidate.parameters);
    await preparation({ encode(encoder) { variance.encode(encoder); }, endFrame() {} }); const varianceControls = await variance.read(); variance.destroy(); variance = undefined;
    fragment = await ResolveFragmentControls.create(b, scene); pose({ pose: 'above' }); const fragmentResults = [];
    for (const control of fragmentControlCases) { fragment.surface.configure(camera.frameView, 10000, 'full'); await preparation({ encode(encoder) { fragment.encode(encoder, camera.frameView, light, control); }, endFrame() { fragment.settle(); } }); fragmentResults.push(await fragment.read()); }
    fragment.destroy(); fragment = undefined;
    alphaControls = await AlphaFragmentControls.create(b, scene); const alphaResults = [];
    for (const originalControl of alphaFragmentCases) {
      const special = originalControl.name === 'alpha-current-outlier-valid-history';
      // New complete spatial axes are [1,.109375,.109375,0,0] at accepted3,target(5,6).
      const control = special ? { ...originalControl, expectedRGB: 1.0063012277873533, spatialRgbExpectation: { phase: 3, pixel: [5, 6], fiveSamples: [1, .109375, .109375, 0, 0], mean: .24375, variance: .14537109375 } } : originalControl;
      if (special && alphaControls.temporal.history.phase !== 3) throw new Error('Analytic spatial RGB control phase drift');
      alphaControls.surface.configure(camera.frameView, 10000, 'full'); await preparation({ encode(encoder) { alphaControls.encode(encoder, camera.frameView, light, control); }, endFrame() { alphaControls.settle(); } });
      const output = await alphaControls.read(); if (special && (output.targetPixel[0] !== 5 || output.targetPixel[1] !== 6)) throw new Error('Analytic spatial RGB control pixel drift'); alphaResults.push(output);
    }
    alphaControls.destroy(); alphaControls = undefined; const spatialResults = [];
    for (const [width, height, controls] of [[17, 13, spatialCases], [3, 2, tinyCases]]) {
      camera.resize(width, height); pose({ pose: 'above' }); spatialControls = await SpatialFragmentControls.create(b, scene, width, height);
      for (const control of controls) { spatialControls.surface.configure(camera.frameView, 10000, 'full'); await preparation({ encode(encoder) { spatialControls.encode(encoder, camera.frameView, light, control); }, endFrame() { spatialControls.settle(); } }); spatialResults.push(await spatialControls.read()); }
      spatialControls.destroy(); spatialControls = undefined;
    }
    // Control extents must not change the frozen16x16 numerical scene/projection.
    camera.resize(current.surface.width, current.surface.height); b.setFrameEffect(effect);
    let boundary;
    async function capture(item, visual) {
      current.capture.prepareSlice(); const phase = current.candidate.history.phase, historyWasValid = current.candidate.history.valid; capturing = true;
      try { await frame(); } finally { capturing = false; }
      const output = await current.capture.read(), geometry = await current.geometry?.read();
      if (item.name === 'above-earth-complete-history') boundary = geometry.centralShellEyeDistance;
      const meta = { name: item.name, phase, visual, geometry, item, width: current.surface.width, height: current.surface.height, historyWasValid, attachmentExtent: [current.surface.width, current.surface.height], canvasDrawingBuffer: [canvas.width, canvas.height], variants: { baseline: 'Passed Alpha+repair, 3f8a99d2 closure', candidate: 'Spatial current color independent of front, same Alpha+repair', full: 'Frozen same-slice full integration' }, scope: 'Offscreen GPU attachment readback; canvas remains16x16; not main-screen performance' };
      results.push({ name: item.name, phase, width: meta.width, height: meta.height, visual });
      await artifact(item.name, output.data, output.layout, meta);
    }
    for (const item of numericCases) {
      if (item.extent) { current = await owner(...item.extent); camera.resize(...item.extent); }
      pose(item); if (item.reset) { current.candidate.invalidate('quality-fixture-reset'); current.baseline.invalidate('quality-fixture-reset'); }
      scene.configure(item.empty ? captureCloudParameters({ ...cloudOptions, coverage: 0 }) : parameters, radiance);
      let distance = item.distance ?? 200;
      if (item.boundary !== undefined) { const value = new Float32Array([boundary]), bits = new Uint32Array(value.buffer); bits[0] += item.boundary; distance = value[0]; }
      current.surface.configure(camera.frameView, distance, item.mode);
      await capture(item, false);
    }
    current = await owner(512, 288); camera.resize(512, 288); scene.configure(parameters, radiance);
    for (let phase = 0; phase < 32; phase++) {
      const item = visualCases.find(item => item.acceptedPhase === phase);
      const state = item ?? { pose: phase < 16 ? 'inside' : 'below', mode: phase < 16 ? 'none' : 'thin', distance: 1000 };
      pose(state);
      if (phase === 16) for (const temporal of [current.baseline, current.candidate]) temporal.invalidate('visual-camera-cut');
      current.surface.configure(camera.frameView, state.distance ?? 200, state.mode);
      if (state.mode === 'thin') { current.surface.data[19] = 3 / current.surface.width; d.queue.writeBuffer(current.surface.buffer, 0, current.surface.data); }
      if (item) await capture(item, true); else await frame();
    }
    // Stable resource evidence excludes all readback, oracle and composition work.
    current = owners[0]; camera.resize(16, 16); pose({ pose: 'inside' }); current.surface.configure(camera.frameView, 200, 'none'); await frame();
    const before = { ...counts }, phase = current.candidate.history.phase;
    for (let index = 0; index < 64; index++) await frame();
    const stable = { before, after: { ...counts }, phaseBefore: phase, phaseAfter: current.candidate.history.phase };
    for (const name of ['textures', 'buffers', 'views', 'groups', 'pipelines', 'waits']) if (counts[name] !== before[name]) throw new Error('Stable resource/wait growth: ' + name);
    if (counts.submits - before.submits !== 64 || current.candidate.history.phase !== phase) throw new Error('Stable accepted phase mismatch');
    const phaseBeforeRepairFailure = [current.baseline.history.phase, current.candidate.history.phase];
    failRepair = true; let repairFailure;
    try { await frame(); } catch (error) { repairFailure = error.message; }
    const phaseAfterRepairFailure = [current.baseline.history.phase, current.candidate.history.phase];
    if (!repairFailure || injectedRepairOrdinal !== 2 || phaseAfterRepairFailure.some((phase, index) => phase !== phaseBeforeRepairFailure[index])) throw new Error('Candidate repair identity/failure/phase mismatch');
    await frame();
    const phaseAfterRepairRecovery = [current.baseline.history.phase, current.candidate.history.phase];
    if (phaseAfterRepairRecovery.some((phase, index) => phase !== (phaseBeforeRepairFailure[index] + 1) % 64)) throw new Error('A strategy repair recovery failed');
    const candidateRepairFault = { candidateOutputViewMatched: injectedRepairOrdinal === 2, matchingRepairOrdinal: injectedRepairOrdinal, strategies: ['baseline', 'candidate'], phaseBeforeRepairFailure, phaseAfterRepairFailure, phaseAfterRepairRecovery };
    const acceptedPhase = current.candidate.history.phase; observerFault = true; let observerFailure;
    try { await frame(); } catch (error) { observerFailure = error.message; }
    if (!observerFailure || current.candidate.history.phase !== (acceptedPhase + 1) % 64) throw new Error('Accepted observer lost history');
    const controller = new AbortController(); controller.abort(new Error('Replacement cancelled'));
    let cancellation; try { await owner(7, 5, controller.signal); } catch (error) { cancellation = error.message; }
    if (!cancellation) throw new Error('Cancelled replacement accepted'); await frame();
    report = { status: 'executed', cases: results, varianceControls, fragmentResults, alphaResults, spatialResults, deviceLimits, stable, repairFailure, candidateRepairFault, observerFailure, cancellation, counts, errors };
    if (errors.length) throw new Error('Native WebGPU validation errors');
  } catch (error) { primaryFailure = error; }
  finally {
    const steps = [
      { label: 'remove effect', release() { b.setFrameEffect(undefined); } },
      { label: 'settle active', release() { if (b.frameActive) b.abortFrame(); scene?.endFrame(); current?.baseline.settle(); current?.candidate.settle(); } },
      { label: 'fragment', release() { fragment?.destroy(); } }, { label: 'variance', release() { variance?.destroy(); } },
      { label: 'alpha controls', release() { alphaControls?.destroy(); } },
      { label: 'spatial controls', release() { spatialControls?.destroy(); } },
    ];
    for (const [index, item] of owners.entries()) for (const name of ['geometry', 'capture', 'candidate', 'baseline', 'surface']) steps.push({ label: index + ' ' + name, release() { item[name]?.destroy(); } });
    steps.push({ label: 'scene', release() { scene?.destroy(); } }, { label: 'textures', release() { textures?.destroy(); } }, { label: 'atmosphere', release() { atmosphere?.destroy(); } }, { label: 'medium', release() { medium.destroy(); } });
    cleanup = cleanupFixture(b, counts, initial, steps, primaryFailure);
  }
  if (cleanup.error) return createFixtureFailure(cleanup.error, { cases: results, counts, errors, cleanup: cleanup.ledger });
  return { result: { ...report, cleanup: cleanup.ledger } };
}

self.onmessage = async event => {
  if (event.data.artifactAck) { acknowledge?.(); acknowledge = undefined; return; }
  try { self.postMessage(await run(event.data.canvas)); }
  catch (error) { self.postMessage(createFixtureFailure(error)); }
  finally { self.close(); }
};
