import { AtmosphereComposite } from '../../../src/render/features/postProcess/hdr/AtmosphereComposite.js';
import type { AtmosphereUniformValues } from '../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js';
export { captureFloatRegion, setDitherMode } from '../unrealNativeDither/sceneWorker.js';

let mode = 0;
const nativeEncode = AtmosphereComposite.prototype.encode;
/** Test-only selector in an unused composite uniform lane. No product switch,
 * extra rendering driver, resource or stable-frame allocation is introduced.
 * The source view uniform is restored before its existing owner resumes.
 */
AtmosphereComposite.prototype.encode = function (encoder, frame, output, input, useBloom) {
  const access = this as unknown as { _values: AtmosphereUniformValues; _capture: unknown };
  if (access._values.dispatch[3] !== mode) {
    access._capture = undefined;
  }
  const saved = frame.values.dispatch[3]!;
  frame.values.dispatch[3] = mode;
  try {
    nativeEncode.call(this, encoder, frame, output, input, useBloom);
  } finally {
    frame.values.dispatch[3] = saved;
  }
};
/** Select the isolated sampler or branch diagnostic outside the rendering loop.
 * @param value Named baseline, candidate or branch evidence mode.
 * @returns Selected numeric uniform mode; values are not public API.
 * @throws Error for a misspelled test mode.
 */
export function setColumnMode(value: string): number {
  if (value === 'linear' || value === 'linearRestore') {
    mode = 0;
  } else if (value === 'cubic' || value === 'cubicBlue') {
    mode = 1;
  } else if (value === 'branch') {
    mode = 2;
  } else {
    throw new Error('Unknown column test mode: ' + value);
  }
  return mode;
}
