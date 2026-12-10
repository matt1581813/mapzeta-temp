import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

/** Freeze the statistical-tap geometry factor and its two bounded native actions. */
async function main() {
  const root = '.ai/subagents_tasks/2026-11-17/cloud-motion-reconstruction';
  const factor = root + '/factors/statisticalTapGeometry';
  const shader = 'src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl';
  const fixtures = 'tests/browser/cloudTemporal/denoising/';
  const baseline = root + '/factors/pairedMomentInit/cloudTemporalResolve.wgsl';
  await mkdir(factor, { recursive: true });
  await mkdir(fixtures + 'fixtures', { recursive: true });
  await copyFile(baseline, fixtures + 'fixtures/zeroCountGeometryBaseline.wgsl', constants.COPYFILE_EXCL);
  const config = JSON.parse(await readFile('tools/cloudReview/motionAboveRevision4BaselineSequenceConfig.json', 'utf8'));
  const sources = [shader, fixtures + 'DenoisingControls.mjs', fixtures + 'confidenceProbe.mjs', fixtures + 'ZeroCountGeometryControls.mjs'];
  const manifest = [];
  for (const source of sources) {
    const destination = factor + '/' + source.slice(source.lastIndexOf('/') + 1);
    const bytes = await readFile(source);
    await writeFile(destination, bytes, { flag: 'wx' });
    config.sourceFiles[source] = destination;
    manifest.push({ path: source, archive: destination, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const capturePath = factor + '/CloudSequenceCapture.mjs';
  const capture = (await readFile(root + '/factors/rejectionDiagnosticR3/CloudSequenceCapture.mjs', 'utf8'))
    .replace('retain their exact R3 source, attachments, and output calculations.', 'retain the selected source, attachments, and output calculations.');
  await writeFile(capturePath, capture, { flag: 'wx' });
  config.sourceFiles[fixtures + 'CloudSequenceCapture.mjs'] = capturePath;
  config.sourceFiles[fixtures + 'fixtures/zeroCountGeometryBaseline.wgsl'] = baseline;
  config.output = '.tmp/.build/cloudMotionRevision4Native';
  config.evidence = root + '/runs/aboveRevision4CandidateSequence';
  config.port = 8899;
  await writeFile('tools/cloudReview/motionAboveRevision4CandidateSequenceConfig.json', JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  config.evidence = root + '/runs/revision4Controls';
  config.action = 'zeroCountControls';
  const roi = config.sequenceOptions.roi;
  delete config.sequenceOptions;
  await writeFile('tools/cloudReview/motionRevision4ControlsConfig.json', JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  const report = { prepared: true, factor: 'Only complete N=0 taps move before geometric validation; incomplete and participating-tap gates unchanged.',
    sources: manifest, diagnosticCapture: { path: capturePath, sha256: createHash('sha256').update(capture).digest('hex') },
    controls: { config: 'tools/cloudReview/motionRevision4ControlsConfig.json', cases: 7, versions: 2 },
    sequence: { config: 'tools/cloudReview/motionAboveRevision4CandidateSequenceConfig.json', frames: 96, roi, extent: config.extent }, nativeRun: false };
  await writeFile(root + '/runs/revision4CandidatePrepare.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report, null, 2));
}

await main();
