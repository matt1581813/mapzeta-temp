/** Test-only fixed trajectory executed through the existing public 60 Hz Worker task API. */
export function createTask(options) {
  const pose = { destination: { x: 6378137 + options.heightMeters, y: 0, z: 0 },
    orientation: { direction: { x: 0, y: 1, z: 0 }, up: { x: 1, y: 0, z: 0 } } };
  let start;
  let complete = false;
  return { execute(timestamp, scene) {
    if (complete) return;
    start ??= timestamp;
    const elapsed = timestamp - start;
    if (elapsed < 2000) return;
    const fraction = Math.min(1, (elapsed - 2000) / 6000);
    const rotation = Math.min(fraction * 2, 1);
    const translation = Math.max(fraction * 2 - 1, 0);
    const yaw = .15 * Math.sin(rotation * Math.PI * 2);
    const pitch = options.pitchRadians + .08 * Math.sin(rotation * Math.PI * 2);
    pose.destination.y = 200 * Math.sin(translation * Math.PI * 2);
    pose.orientation.direction.x = Math.sin(pitch);
    pose.orientation.direction.y = Math.cos(pitch) * Math.cos(yaw);
    pose.orientation.direction.z = Math.cos(pitch) * Math.sin(yaw);
    scene.camera.setView(pose);
    complete = fraction === 1;
  } };
}
