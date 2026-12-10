/** Bounded visual evidence only. Recording overhead is included; this is not a clean performance benchmark. */
export async function captureReview(viewer, environment, scenario) {
  const status = document.getElementById('status');
  const canvas = viewer.canvas;
  const run = location.pathname.split('/').filter(Boolean)[0] ?? 'baseline';
  const stamp = Date.now();
  const saved = [];
  const upload = async (name, bytes) => {
    const response = await fetch('/capture/' + run + '-' + stamp + '-' + name, { method: 'POST', body: bytes });
    if (!response.ok) throw new Error('Evidence save failed: ' + response.status);
    saved.push(name);
  };
  const pose = async (fraction) => {
    // Rotation and translation are separate, return-to-origin segments.
    const rotation = Math.min(fraction * 2, 1);
    const translation = Math.max(fraction * 2 - 1, 0);
    const yaw = .15 * Math.sin(rotation * Math.PI * 2);
    const pitch = scenario.pitchRadians + .08 * Math.sin(rotation * Math.PI * 2);
    await viewer.camera.setView({ destination: { x: 6378137 + scenario.heightMeters, y: 200 * Math.sin(translation * Math.PI * 2), z: 0 },
      orientation: { direction: { x: Math.sin(pitch), y: Math.cos(pitch) * Math.cos(yaw), z: Math.cos(pitch) * Math.sin(yaw) }, up: { x: 1, y: 0, z: 0 } } });
  };
  await pose(0);
  await viewer.scene.resetAntiAliasingHistory();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const stream = canvas.captureStream(30);
  const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 12000000 });
  const chunks = [];
  let bytes = 0;
  let firstChunk;
  const ready = new Promise((resolve) => { firstChunk = resolve; });
  recorder.ondataavailable = (event) => {
    chunks.push(event.data);
    bytes += event.data.size;
    if (event.data.size > 0) firstChunk();
  };
  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = resolve;
    recorder.onerror = (event) => reject(event.error ?? new Error('Video capture failed'));
  });
  let taskId;
  let initial;
  let final;
  let started;
  let wallStarted;
  recorder.start(1000);
  try {
    // Wait for actual encoded media before starting motion, so encoder startup
    // cannot silently remove the initial stationary part of the evidence.
    await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('Recorder startup deadline')), 10000))]);
    initial = await viewer.inspect();
    started = performance.now();
    wallStarted = Date.now();
    taskId = await viewer.scene.frameTasks.addWorkerTask({ moduleId: 'cloud-review-motion', version: '1', options: scenario });
    status.textContent = scenario.label + ' · Worker 内执行旋转／平移／恢复';
    await new Promise((resolve) => setTimeout(resolve, scenario.durationMs + 1000));
    final = await viewer.inspect();
  } finally {
    if (taskId !== undefined) await viewer.scene.frameTasks.removeWorkerTask(taskId);
    recorder.stop();
    await stopped;
    for (const track of stream.getTracks()) track.stop();
  }
  if (bytes > 24 * 1024 * 1024) throw new Error('Review video exceeded its 24 MiB evidence allowance');
  await upload('motion.webm', new Blob(chunks, { type: recorder.mimeType }));
  await upload('metadata.json', JSON.stringify({ run, environment, scenario, initial, final,
    motionDriver: 'public Worker 60 Hz frame task; no main-thread rAF camera updates', wallStarted,
    sourceVideoMatch: 'Same reported defect scenario and visible controls; exact original camera path was not recorded by the user video.',
    elapsedMs: performance.now() - started, recordedFramesPerSecond: 30,
    recordingOverheadIncluded: true, screen: { width: screen.width, height: screen.height, pixelRatio: devicePixelRatio },
    canvas: { width: canvas.width, height: canvas.height }, saved }));
  status.textContent = '已保存 Worker 驱动的原尺寸运动录像；场景已释放。';
}
