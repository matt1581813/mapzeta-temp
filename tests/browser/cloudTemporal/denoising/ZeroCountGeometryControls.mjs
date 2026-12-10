import { FragmentControls } from './DenoisingControls.mjs';
import baselineResolve from './fixtures/zeroCountGeometryBaseline.wgsl';
import candidateResolve from '../../../../src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl';

/** Prepare the real production role class with exact frozen R3 shader bytes. */
async function _prepareBaseline(owner) {
  const productionEntry = '@fragment fn displayFragmentMain(@builtin(position) p:vec4f)->CloudResolveOutput {';
  const diagnosticEntry = 'fn unusedProductionResolve(p:vec4f)->CloudResolveOutput {';
  for (const roles of [owner.temporal._roles, owner.diagnostics]) {
    const diagnostic = roles === owner.diagnostics;
    const candidate = diagnostic ? candidateResolve.replace(productionEntry, diagnosticEntry) : candidateResolve;
    const baseline = diagnostic ? baselineResolve.replace(productionEntry, diagnosticEntry) : baselineResolve;
    for (let index = 0; index < roles.length; index++) {
      const original = roles[index];
      const options = original._options;
      if (options.code.split(candidate).length !== 2) {
        throw new Error('Selected production resolve source drift in baseline control');
      }
      const replacement = new original.constructor(owner.b, {
        ...options,
        shaderId: options.shaderId + '/exact-r3-counterexample',
        code: options.code.replace(candidate, baseline),
      });
      try {
        await replacement.prepare();
      } catch (error) {
        replacement.destroy();
        throw error;
      }
      original.destroy();
      roles[index] = replacement;
    }
  }
}

/** Compare the old and candidate native resolve on identical external texels. */
export async function runZeroCountGeometryControls(b, runtime, capture) {
  const scene = runtime._environment._current.clouds.pass;
  const owners = [];
  const rows = [];
  const cases = [
    { name: 'complete-zero-count-transparent-tap-moved', pattern: 7, baseline: 6, candidate: 3 },
    { name: 'incomplete-zero-count-tap-retains-footprint-gate', pattern: 8, baseline: 7, candidate: 7 },
    { name: 'positive-count-transparent-history-still-rejected', pattern: 0,
      historyFront: -1, historyColor: 0, historyOpacity: 0, baseline: 6, candidate: 6 },
    { name: 'entirely-unobserved-history-still-falls-back', pattern: 0,
      count: 0, historyFront: -1, historyColor: 0, historyOpacity: 0, baseline: 6, candidate: 4 },
    { name: 'later-observed-transparent-tap-still-rejects', pattern: 9, baseline: 6, candidate: 6 },
    { name: 'fully-observed-positive-front-history-unchanged', pattern: 0, baseline: 3, candidate: 3 },
    { name: 'same-eye-zero-count-mixed-history-unchanged', pattern: 7,
      translation: [0, 0, 0], baseline: 3, candidate: 3 },
  ];
  try {
    for (const version of ['baseline', 'candidate']) {
      const owner = await FragmentControls.create(b, scene, { width: 17, height: 13 });
      owners.push(owner);
      if (version === 'baseline') await _prepareBaseline(owner);
      for (const item of cases) {
        const expectedRoute = version === 'baseline' ? item.baseline : item.candidate;
        const row = await owner.frame(capture, {
          phase: 0, projection: 'perspective', checker: false,
          currentColor: .7, historyColor: .14127329, count: 4, variance: 0,
          shiftX: .25, shiftY: .13, translation: [2, 0, 0], targetPixel: [5, 4],
          ...item,
        });
        const target = row.target;
        if (target.diagnostic[0] !== expectedRoute || target.complete !== 1 ||
            target.color.some(value => !Number.isFinite(value)) || target.moments[1] !== 0) {
          throw new Error('Zero-count geometry route/metadata mismatch ' + JSON.stringify({ version, row }));
        }
        if (expectedRoute === 3) {
          const mixed = item.pattern === 7;
          if (!(target.count >= 1 && target.count <= 4) || target.front < 0 ||
              (mixed && !(target.diagnostic[1] > 0 && target.diagnostic[1] < 1)) ||
              (!mixed && target.diagnostic[1] !== 1) ||
              target.color.slice(0, 3).some(value => Math.abs(value - .14127329) > 2e-6)) {
            throw new Error('Participating history failed to retain real statistics ' + JSON.stringify({ version, row }));
          }
        } else if (target.count !== 0 ||
            target.color.slice(0, 3).some(value => Math.abs(value - .7) > 2e-6)) {
          throw new Error('Rejected/unobserved history bypassed current fallback ' + JSON.stringify({ version, row }));
        }
        rows.push({ version, ...row });
      }
    }
    return { status: 'passed', cases: rows.length, rows,
      reference: 'Both versions execute the real production role class; only external texels are seeded.' };
  } finally {
    for (const owner of owners) owner.destroy();
  }
}
