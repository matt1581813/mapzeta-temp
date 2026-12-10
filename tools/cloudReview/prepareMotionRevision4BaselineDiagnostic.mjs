import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

/** Freeze first-failing-tap diagnostics without changing the R3 production shader. */
async function main() {
  const root = '.ai/subagents_tasks/2026-11-17/cloud-motion-reconstruction';
  const factor = root + '/factors/rejectionDiagnosticR3';
  const configPath = 'tools/cloudReview/motionAboveRevision4BaselineSequenceConfig.json';
  const shaderPath = root + '/factors/pairedMomentInit/cloudTemporalResolve.wgsl';
  const fixturePath = root + '/runs/revision3Sources/tests/browser/cloudTemporal/denoising/CloudSequenceCapture.mjs';
  const shader = await readFile(shaderPath, 'utf8');
  const originalSHA = createHash('sha256').update(shader).digest('hex');
  if (originalSHA !== 'a12cc905e44cdcf8de34ff477bdc4829685280a9b8ac9d19ddc15dfcd553a369') {
    throw new Error('Frozen R3 resolve source identity changed');
  }
  // Invalid history fields are unused by production output. Only the separate
  // diagnostic pass exposes these fields, with original rejection order intact.
  const edits = [
    [
      'return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,6u,-1.0);',
      'return CloudResolveHistorySample(vec4f(0),vec2f(0),w,f32(10*(y*2+x))+select(1.0,2.0,tapColor.a!=0.0),false,6u,metadata.g*(255.0/31.0));',
    ],
    [
      'return CloudResolveHistorySample(vec4f(0),vec2f(0),0,0,false,6u,-1.0);',
      'return CloudResolveHistorySample(vec4f(0),vec2f(0),w,f32(10*(y*2+x))+select(select(5.0,4.0,!expected.valid),3.0,!projected.valid),false,6u,metadata.g*(255.0/31.0));',
    ],
    [
      'if(!history.valid){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),history.reason,0,0,0);}',
      'if(!history.valid){return resolveEvaluation(resolveOutput(current.color,current.front,true,currentCount,0),history.reason,history.support,history.count,max(history.front,0.0));}',
    ],
  ];
  let diagnostic = shader;
  for (const [before, after] of edits) diagnostic = diagnostic.replace(before, after);
  // The two original route6 returns intentionally share one anchor, consumed
  // left-to-right. Reverse application must recover the exact frozen bytes.
  let restored = diagnostic;
  for (const [before, after] of edits.toReversed()) restored = restored.replace(after, before);
  if (restored !== shader || diagnostic === shader || diagnostic.includes(edits[0][0])) {
    throw new Error('First-failing-tap diagnostic patch did not match R3');
  }
  const fixture = await readFile(fixturePath, 'utf8');
  const anchor = 'role._options.code.replace(';
  if (fixture.split(anchor).length !== 2) throw new Error('Frozen R3 diagnostic fixture identity changed');
  const patcher = `\nconst rejectionDiagnosticEdits = ${JSON.stringify(edits, null, 2)};\n
// Apply only while preparing the separate diagnostic pass; production roles
// retain their exact R3 source, attachments, and output calculations.
function sequenceRejectionDiagnostic(code) {
  for (const [before, after] of rejectionDiagnosticEdits) {
    if (!code.includes(before)) throw new Error('R3 first-failing-tap diagnostic anchor drift');
    code = code.replace(before, after);
  }
  return code;
}\n`;
  const capture = fixture.replace(anchor, 'sequenceRejectionDiagnostic(role._options.code).replace(') + patcher;
  const config = JSON.parse(await readFile('tools/cloudReview/motionAboveRevision3SequenceConfig.json', 'utf8'));
  config.output = '.tmp/.build/cloudMotionRevision4BaselineSequence';
  config.evidence = root + '/runs/aboveRevision4BaselineSequence';
  config.port = 8899;
  config.sourceFiles['tests/browser/cloudTemporal/denoising/CloudSequenceCapture.mjs'] = factor + '/CloudSequenceCapture.mjs';
  await mkdir(factor, { recursive: true });
  await writeFile(factor + '/cloudTemporalResolve.wgsl', diagnostic, { flag: 'wx' });
  await writeFile(factor + '/CloudSequenceCapture.mjs', capture, { flag: 'wx' });
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  const report = {
    prepared: true,
    config: configPath,
    productionShader: { path: shaderPath, sha256: originalSHA, unchanged: true },
    diagnosticShader: { path: factor + '/cloudTemporalResolve.wgsl', sha256: createHash('sha256').update(diagnostic).digest('hex') },
    diagnosticCapture: { path: factor + '/CloudSequenceCapture.mjs', sha256: createHash('sha256').update(capture).digest('hex') },
    patchReversibleToExactR3: restored === shader,
    diagnosticRoute6: ['route=6', '10*tapIndex+subreason', 'firstBadTapWeight', 'firstBadTapCount'],
    tapIndex: 'row-major 0..3 in original y/x gather order',
    subreasons: {
      1: 'negative front rejected because eye moved or projection is orthographic',
      2: 'negative front with nonzero alpha, takes priority over subreason 1',
      3: 'historical representative point projection invalid',
      4: 'guide projection invalid, historical point valid',
      5: 'both projections valid but representative displacement exceeds original one-pixel gate',
    },
    allOtherRoutes: 'unchanged diagnostic semantics',
    limitations: 'First failing tap only; N=0 first failure does not prove later taps would pass.',
    nativeRun: false,
  };
  await writeFile(root + '/runs/revision4BaselineDiagnosticPrepare.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report, null, 2));
}

await main();
