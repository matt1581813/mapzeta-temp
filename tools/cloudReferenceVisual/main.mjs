import { DefaultLoadingManager, PerspectiveCamera, Scene, Vector2, Vector3, AgXToneMapping } from 'three';
import { WebGPURenderer, RenderPipeline } from 'three/webgpu';
import { context, pass, toneMapping, uniform, vec4 } from 'three/tsl';
import { AtmosphereContext, AtmosphereParameters, aerialPerspective } from '@takram/three-atmosphere/webgpu';
import { clouds } from '@yong_three/three-clouds/webgpu';

const cases = { below: { height: 400, pitch: .85, sun: 45 }, inside: { height: 1600, pitch: -.12, sun: 45 }, above: { height: 3800, pitch: -.3, sun: 65 } };
const status = document.getElementById('status');
const apply = document.getElementById('apply');
const motion = document.getElementById('motion');
const assetNames = new Set(['local_weather.png', 'shape.bin', 'shape_detail.bin', 'turbulence.png', 'stbn.bin', 'stars.bin']);

/** Observe the unmodified reference passes, with a bounded host-owned camera trajectory. */
async function main() {
  const session = await (await fetch('/session', { cache: 'no-store' })).json();
  if (session.hostSHA !== __CLOUD_HOST_SOURCE_SHA__) throw new Error('页面源码与服务不匹配，请重新加载');
  const query = new URLSearchParams(location.search);
  const recordingLabel = document.getElementById('recording');
  const historyLabel = document.getElementById('history');
  async function post(route, data) {
    const response = await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: session.serverId, hostSHA: session.hostSHA, ...data }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? '服务保存失败');
    return result;
  }
  if (query.has('case')) document.getElementById('case').value = query.get('case');
  if (query.has('mode')) document.getElementById('mode').value = query.get('mode');
  DefaultLoadingManager.setURLModifier(url => {
    const name = new URL(url, location.href).pathname.split('/').pop();
    if (!assetNames.has(name)) throw new Error('Unexpected reference asset URL: ' + url);
    return '/assets/' + name;
  });
  const renderer = new WebGPURenderer({ requiredLimits: { maxSampledTexturesPerShaderStage: 32 }, powerPreference: 'high-performance', trackTimestamp: false });
  renderer.highPrecision = true;
  renderer.setPixelRatio(1);
  renderer.setSize(2560, 1440, false);
  document.body.prepend(renderer.domElement);
  await renderer.init();
  if (!renderer.backend.isWebGPUBackend) throw new Error('Reference fell back from WebGPU');
  const scene = new Scene();
  const camera = new PerspectiveCamera(60, 2560 / 1440, 1, 400000);
  const atmosphereParameters = new AtmosphereParameters();
  atmosphereParameters.groundAlbedo.setScalar(.1);
  const atmosphere = new AtmosphereContext(atmosphereParameters);
  atmosphere.occludeHigherOrderScattering = true;
  atmosphere.camera = camera;
  renderer.contextNode = context({ ...renderer.contextNode.value, getAtmosphere: () => atmosphere });
  const scenePass = pass(scene, camera, { samples: 0 });
  const source = scenePass.getTextureNode('output');
  const depth = scenePass.getTextureNode('depth');
  const volume = clouds(depth);
  volume.qualityPreset = 'high';
  volume.coverage = .3;
  volume.resolutionScale = 1;
  volume.localWeatherVelocity.setScalar(0);
  volume.shapeVelocity.setScalar(0);
  volume.shapeDetailVelocity.setScalar(0);
  await volume.loadDefaultTexturesAsync();
  const air = aerialPerspective(source, depth);
  air.shadowLengthNode = volume.getShadowLengthNode();
  if (air.skyNode) { air.skyNode.shadowLengthNode = volume.getShadowLengthNode(); air.skyNode.showStars = false; }
  const composite = vec4(air.rgb.mul(volume.a.oneMinus()).add(volume.rgb), 1);
  const pipeline = new RenderPipeline(renderer, toneMapping(AgXToneMapping, uniform(10), composite));
  const look = new Vector3();
  const actualSize = new Vector2();
  let caseName = document.getElementById('case').value;
  let scenario = cases[caseName];
  let ready = false, retired = false, displayed = 0, frameCount = 0;
  let active, probe, smoke;
  let phase = 'preparing', autoStarted = false, heartbeatPending = false, lastHeartbeat = 0;
  const errors = [], visibilityEvents = [];
  const info = renderer.backend.device.adapterInfo;
  const adapter = { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description };
  const setPose = seconds => {
    const yaw = .024 * Math.min(4, Math.max(0, seconds - 4));
    camera.position.set(6378137 + scenario.height, 0, 8 * Math.min(4, Math.max(0, seconds - 8)));
    camera.up.set(1, 0, 0);
    look.set(Math.sin(scenario.pitch), Math.cos(scenario.pitch) * Math.cos(yaw), Math.cos(scenario.pitch) * Math.sin(yaw)).add(camera.position);
    camera.lookAt(look); camera.updateMatrixWorld();
  };
  const snapshot = () => ({ reference: session.reference, sourceSHA: session.sourceSHA, serverId: session.serverId,
    hostSHA: session.hostSHA, canvas: [renderer.domElement.width, renderer.domElement.height], backend: 'WebGPU', adapter,
    userAgent: navigator.userAgent, requestedBrowser: query.get('browser') ?? 'manual', visibility: document.visibilityState,
    documentHasFocus: document.hasFocus(), visibilityEvents, case: caseName, mode: volume.temporalUpscale ? 'upscale' : 'full',
    scenario, temporalUpscale: volume.temporalUpscale, resolutionScale: volume.resolutionScale, qualityPreset: volume.qualityPreset,
    exposure: 10, toneMapping: 'AgX', groundAlbedo: .1, coverage: .3, temporalAlpha: volume.resolveNode.temporalAlpha.value,
    varianceGamma: volume.resolveNode.varianceGamma.value, camera: camera.position.toArray(),
    direction: camera.getWorldDirection(look).toArray(), renderCalls: frameCount, phase, retired, smoke, recordingId: active?.id, errors });
  const configure = () => {
    caseName = document.getElementById('case').value; scenario = cases[caseName];
    if (!scenario) throw new Error('未知视角');
    volume.temporalUpscale = document.getElementById('mode').value === 'upscale';
    const angle = scenario.sun * Math.PI / 180;
    atmosphere.sunDirectionECEF.value.set(Math.sin(angle), -Math.cos(angle), 0);
    atmosphere.moonDirectionECEF.value.copy(atmosphere.sunDirectionECEF.value).negate();
    setPose(0); volume.resetHistory();
  };
  configure();
  recordingLabel.textContent = '本页尚未录制；旧文件不算本次完成。';
  document.getElementById('session').textContent = '服务 ' + session.serverId + '\n源码 ' + session.sourceSHA.slice(0, 16);
  const release = (reason = '场景已释放') => {
    if (retired) return;
    retired = true; phase = 'released';
    if (probe) { clearTimeout(probe.deadline); probe.reject(new Error(reason)); probe = undefined; }
    if (active) {
      active.abortReason ??= reason; clearTimeout(active.deadline);
      if (active.recorder.state === 'recording') active.recorder.stop();
    }
    renderer.setAnimationLoop(null); clearTimeout(prepareDeadline); clearTimeout(pageDeadline);
    volume.dispose(); atmosphere.dispose(); pipeline.dispose(); renderer.dispose();
    apply.disabled = true; motion.disabled = true;
    recordingLabel.textContent = reason + '；本页不会再产生新录像。历史记录单独列出。'; status.textContent = reason;
  };
  const fail = error => {
    const message = String(error?.message ?? error); errors.push(message); release('本次失败：' + message);
    void post('/result', { status: 'failed', message, ...snapshot() }).catch(console.error);
  };
  window.addEventListener('error', event => fail(event.error ?? event.message));
  window.addEventListener('unhandledrejection', event => fail(event.reason));
  for (const name of ['visibilitychange', 'focus', 'blur']) {
    (name === 'visibilitychange' ? document : window).addEventListener(name, () => {
      visibilityEvents.push({ event: name, utc: new Date().toISOString(), visibility: document.visibilityState,
        focus: document.hasFocus(), renderCalls: frameCount });
      if (active && name === 'visibilitychange' && document.visibilityState !== 'visible') fail(new Error('标签变为隐藏，本次动态观察无效'));
    });
  }
  // Only real animation-loop/render calls supply probe timestamps. Visibility is not proof.
  const runProbe = () => {
    if (!ready || retired || probe || active) throw new Error('场景未就绪或已有观察进行中');
    phase = 'preflight'; apply.disabled = true; motion.disabled = true;
    recordingLabel.textContent = '正在检查真实连续渲染调用（不录制）…';
    return new Promise((resolve, reject) => {
      probe = { resolve, reject, frames: new Float64Array(20000), count: 0, stableFrames: 0, started: undefined };
      probe.deadline = setTimeout(() => {
        if (probe) { const pending = probe; probe = undefined; pending.reject(new Error('连续帧预检超过10秒；未开始录像')); }
      }, 10000);
    });
  };
  const checkCadence = async () => {
    smoke = await runProbe();
    if (!smoke.passed) throw new Error('连续帧检查未通过：' + JSON.stringify(smoke.cadence?.reasons ?? smoke));
    phase = 'ready'; apply.disabled = false; motion.disabled = false;
    recordingLabel.textContent = '预检通过：' + smoke.cadence.frameCount + '次渲染调用，' + smoke.cadence.fps.toFixed(1) + ' fps；尚未录制，未测GPU完成时间。';
    return smoke;
  };
  const persist = async capture => {
    clearTimeout(capture.deadline); capture.stream.getTracks().forEach(track => track.stop());
    phase = retired ? 'released' : 'saving';
    if (!retired) recordingLabel.textContent = '保存并检查本次 ' + capture.id + '（尚未完成）…';
    const blob = new Blob(capture.parts, { type: capture.recorder.mimeType }); capture.parts = [];
    const upload = await fetch('/video?id=' + capture.id + '&server=' + session.serverId, { method: 'POST', body: blob });
    const video = await upload.json(); if (!upload.ok) throw new Error(video.error ?? '录像写入失败');
    const result = await post('/complete', { ...capture.native, recordingId: capture.id,
      frames: Array.from(capture.frames.subarray(0, capture.count)), startedUTC: capture.startedUTC,
      endedUTC: capture.endedUTC, abortReason: capture.abortReason, visibilityEvents,
      captureFps: 60, bitrateHint: 16000000, recordingBytes: blob.size });
    historyLabel.textContent = '历史（已结束）\n' + capture.id + '\n' + result.completedUTC + '\n' +
      (result.valid ? '连续帧有效；画质待审阅' : '无效/失败证据，不是有效录像') + '\n' + result.video.file;
    active = undefined;
    if (!retired) {
      phase = result.valid ? 'saved' : 'invalid';
      recordingLabel.textContent = (result.valid ? '本次落盘和连续帧检查完成：' : '本次已落盘但观察无效：') + capture.id +
        '\n' + result.cadence.frameCount + '次渲染调用 · ' + result.cadence.fps.toFixed(1) + ' fps\n' + result.completedUTC;
      apply.disabled = false; motion.disabled = false;
    }
    return result;
  };
  const startRecording = async (nextCase, nextMode) => {
    if (active || retired || probe || !ready || !['ready', 'saved', 'invalid'].includes(phase)) throw new Error('当前不能开始新录制');
    if (nextCase !== undefined) document.getElementById('case').value = nextCase;
    if (nextMode !== undefined) document.getElementById('mode').value = nextMode;
    recordingLabel.textContent = '创建新观察；尚无本次文件。'; configure(); await checkCadence();
    apply.disabled = true; motion.disabled = true; phase = 'allocating';
    const allocated = await post('/recording', snapshot());
    const capture = { id: allocated.id, native: snapshot(), parts: [], bytes: 0,
      frames: new Float64Array(20000), count: 0, startedUTC: undefined, endedUTC: undefined, started: undefined };
    capture.stream = renderer.domElement.captureStream(60);
    capture.recorder = new MediaRecorder(capture.stream, { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 16000000 }); active = capture;
    capture.recorder.onstart = () => {
      capture.started = performance.now(); capture.startedUTC = new Date().toISOString(); phase = 'recording';
      recordingLabel.textContent = '录制中：' + capture.id + '\n' + caseName + ' / ' + capture.native.mode + '\n开始 ' + capture.startedUTC;
      // A deadline stops capture; it never generates or renders a frame.
      capture.deadline = setTimeout(() => fail(new Error('轨迹超过25秒；保留失败')), 25000);
    };
    capture.recorder.ondataavailable = event => {
      capture.bytes += event.data.size; capture.parts.push(event.data);
      if (capture.bytes > 40 * 1024 * 1024 && capture.recorder.state === 'recording') fail(new Error('录像超过40MiB'));
    };
    capture.recorder.onerror = event => fail(event.error ?? new Error('MediaRecorder失败'));
    capture.done = new Promise((resolve, reject) => {
      capture.recorder.onstop = () => { persist(capture).then(resolve, error => { fail(error); reject(error); }); };
    });
    capture.done.catch(console.error); capture.recorder.start(1000);
    return { recordingId: capture.id, done: capture.done };
  };
  document.getElementById('stop').onclick = () => release();
  apply.onclick = () => { configure(); phase = 'ready'; recordingLabel.textContent = '已应用；本次尚未录制。'; };
  motion.onclick = () => { void startRecording().catch(fail); };
  window.cloudReference = { snapshot, smoke: checkCadence, start: startRecording, release };
  const prepareDeadline = setTimeout(() => { if (!ready) fail(new Error('原版资源准备超过120秒')); }, 120000);
  const pageDeadline = setTimeout(() => release('本页有限观察时间结束'), 240000);
  renderer.setAnimationLoop(now => {
    if (retired) return;
    try {
      if (active?.started !== undefined && phase === 'recording') setPose(Math.min(16, (now - active.started) / 1000));
      pipeline.render(); frameCount++;
      const stamp = performance.now();
      if (!ready && frameCount > 16 && atmosphere.lutNode.currentVersion !== undefined && !atmosphere.lutNode.updating) {
        renderer.getDrawingBufferSize(actualSize);
        if (actualSize.x !== 2560 || actualSize.y !== 1440 || adapter.vendor !== 'nvidia') throw new Error('必须是真实2560×1440 NVIDIA WebGPU');
        ready = true; phase = 'ready'; clearTimeout(prepareDeadline); apply.disabled = false; motion.disabled = false;
        void post('/result', { status: 'ready', ...snapshot() }).catch(fail);
      }
      if (probe) {
        if (atmosphere.lutNode.updating) probe.stableFrames = 0;
        else if (++probe.stableFrames >= 4) {
          probe.started ??= stamp;
          if (probe.count >= probe.frames.length) throw new Error('预检超过有界帧数');
          probe.frames[probe.count++] = stamp - probe.started;
          if (stamp - probe.started >= 2000) {
            const pending = probe; probe = undefined; clearTimeout(pending.deadline);
            void post('/preflight', { ...snapshot(), frames: Array.from(pending.frames.subarray(0, pending.count)) }).then(pending.resolve, pending.reject);
          }
        }
      }
      if (active?.started !== undefined && phase === 'recording') {
        if (active.count >= active.frames.length) throw new Error('轨迹超过有界帧数');
        active.frames[active.count++] = stamp - active.started;
        if (stamp - active.started >= 16000) { active.endedUTC = new Date().toISOString(); phase = 'stopping'; active.recorder.stop(); }
      }
      if (ready && !autoStarted && query.has('auto')) {
        autoStarted = true;
        if (query.get('auto') === 'smoke') void checkCadence().catch(fail);
        else if (query.get('auto') === 'record') void startRecording().catch(fail);
      }
      if (ready && stamp - lastHeartbeat > 2000 && !heartbeatPending) {
        lastHeartbeat = stamp; heartbeatPending = true;
        void fetch('/session', { cache: 'no-store' }).then(response => response.json()).then(current => {
          if (current.serverId !== session.serverId) throw new Error('服务进程已更换，请重新加载');
        }).catch(fail).finally(() => { heartbeatPending = false; });
      }
      if (stamp - displayed > 500) {
        displayed = stamp;
        status.textContent = phase + '\n实际2560×1440 · NVIDIA ' + adapter.architecture + '\nrAF/渲染调用 ' + frameCount + '帧（未测GPU完成）\n' +
          'DOM ' + document.visibilityState + ' / focus ' + document.hasFocus() + '\n可见性不是连续帧证明；必须检查落盘和视频包时间。';
      }
    } catch (error) { fail(error); }
  });
}
main().catch(error => { status.textContent = '初始化失败：' + String(error); console.error(error); });
