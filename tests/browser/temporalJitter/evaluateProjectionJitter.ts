import { Matrix4 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { TemporalJitter } from '../../../src/render/features/temporalReconstruction/TemporalJitter.js';

/** Calculate the original eight samples through the real Camera/FrameView adapter,with independent matrix identities and residuals.
 * @param orthographic Actual admitted projection choice.
 * @returns Plain numeric evidence suitable for native structured clone; no Scene/GPU execution is claimed.
 * @throws Actual calculation error; no alternate algorithm or legacy renderer supplies output.
 */
export function evaluateProjectionJitter(orthographic: boolean) {
  const camera = new Camera(640, 360, {
    view: {
      destination: { x: 0, y: 0, z: 7000000 },
      orientation: { direction: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 } },
    },
    projection: orthographic
      ? { kind: 'orthographic', width: 20, near: 1, far: 1000 }
      : { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 1000 },
  });
  const base = camera.frameView;
  const before = Matrix4.clone(base.projection);
  const beforeVp = Matrix4.clone(base.viewProjection);
  const jitter = new TemporalJitter({ width: 640, height: 360 });
  const samples = [];
  const output = jitter.prepare(base);
  let maximumInverseError = 0;
  let stable = true;
  for (let phase = 0; phase < 8; phase++) {
    const frame = jitter.prepare(base);
    const inverse = Matrix4.multiply(frame.projection, frame.inverseProjection, new Matrix4());
    for (let element = 0; element < 16; element++) {
      maximumInverseError = Math.max(
        maximumInverseError,
        Math.abs(inverse[element]! - Matrix4.IDENTITY[element]!)
      );
    }
    stable &&=
      frame === output &&
      frame.positionWC === base.positionWC &&
      frame.positionHigh === base.positionHigh &&
      frame.positionLow === base.positionLow &&
      frame.viewMatrix === base.viewMatrix;
    samples.push({
      phase: jitter.index,
      pixels: Array.from(jitter.pixels),
      uv: Array.from(jitter.uv),
      projection: Matrix4.toArray(frame.projection),
      inverseProjection: Matrix4.toArray(frame.inverseProjection),
      viewProjection: Matrix4.toArray(frame.viewProjection),
      relativeViewProjection: Matrix4.toArray(frame.relativeViewProjection),
    });
    jitter.commit();
  }
  return {
    orthographic,
    samples,
    maximumInverseError,
    stable,
    baseUnchanged: Matrix4.equals(base.projection, before) && Matrix4.equals(base.viewProjection, beforeVp),
    finalIndex: jitter.index,
  };
}
