import { Viewer, type ViewerOptions, type ModelOptions, type EarthOrientationOptions } from 'mapzeta';
import { Cartesian3, FixedFrameTransforms, Matrix4 } from '@cesium/core';

const earthOrientation: EarthOrientationOptions = { mode: 'icrf', addNewLeapSeconds: false };
const options: ViewerOptions = {
  globe: false,
  earthOrientation,
  hdrConfiguration: { enabled: false },
  antiAliasingConfiguration: { mode: 'off' },
};
const model: ModelOptions = {
  url: './Box.gltf',
  modelMatrix: FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(114, 30, 15)),
};

/** Exercise published declarations and independent core types; not executed as the browser fixture.
 * @param container Browser host for the public Viewer API.
 * @returns Actual asynchronous Viewer/model lifecycle completion when called.
 * @throws Original initialization,configuration or resource error.
 */
export async function consume(container: HTMLElement): Promise<void> {
  const viewer = await Viewer.create(container, options);
  const handle = await viewer.scene.models.load(model);
  await handle.configure({ modelMatrix: Matrix4.clone(model.modelMatrix as Matrix4, new Matrix4()) });
  await viewer.scene.updateHdrConfiguration({ enabled: false });
  await viewer.scene.updateAntiAliasingConfiguration({ mode: 'off' });
  await handle.destroy();
  await viewer.destroy();
}
