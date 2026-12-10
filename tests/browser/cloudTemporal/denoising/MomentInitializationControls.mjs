import { FragmentControls } from './DenoisingControls.mjs';

/** A single observed history texel contributes a small non-power-of-two
 * bilinear weight. Its stored population variance is exactly zero.
 */
export async function runMomentInitializationControls(b, runtime, capture) {
  const scene = runtime._environment._current.clouds.pass;
  const owner = await FragmentControls.create(b, scene, { width: 17, height: 13 });
  const rows = [];
  try {
    for (const shiftX of [.0029459773, .001567840576, .0031, .0001]) {
      const row = await owner.frame(capture, {
        name: 'single-observed-history-zero-variance-' + shiftX,
        phase: 0, projection: 'perspective', checker: false, currentColor: .14127329,
        historyColor: .14127329, count: 1, variance: 0, pattern: 6,
        shiftX, shiftY: .13, targetPixel: [5, 4],
      });
      const signal = row.target;
      if (signal.diagnostic[0] !== 3 || !(signal.diagnostic[1] > 0 && signal.diagnostic[1] < .01) ||
        signal.count !== 1 || signal.complete !== 1 || signal.moments[1] !== 0 ||
        !Number.isFinite(signal.front) || signal.front < 0 ||
        signal.color.slice(0, 3).some(value => Math.abs(value - .14127329) > 2e-6))
        throw new Error('Single observed history tap fabricated population variance ' + JSON.stringify(row));
      rows.push(row);
    }
    return { status: 'passed', cases: rows.length, rows };
  } finally {
    owner.destroy();
  }
}
