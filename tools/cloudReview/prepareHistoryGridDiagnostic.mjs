import {readFile,writeFile,mkdir} from 'node:fs/promises';

/** Combine the verified stable-grid and history policies while freezing old
 * sampling phases, so full-kernel inputs remain exactly comparable. */
async function main(){
  const root='.ai/subagents_tasks/2026-11-17/cloud-history-convergence/historyGridSource';
  await mkdir(root,{recursive:true});
  const config=JSON.parse(await readFile('tools/cloudReview/gridSequenceConfig.json','utf8'));
  const history='src/render/features/temporalReconstruction/clouds/CloudTemporalHistory.ts';
  const parameters='src/render/features/temporalReconstruction/clouds/CloudTemporalParameters.ts';
  const historyBytes=(await readFile(history,'utf8')).replace("import { CLOUD_TEMPORAL_PERIOD } from '../../volume/clouds/CloudBayerSampling.js';\n",'').replace('% CLOUD_TEMPORAL_PERIOD','% 64');
  const parameterBytes=(await readFile(parameters,'utf8')).replace("import { cloudTemporalOffset }", "import { cloudBayerOffsets }").replace('cloudTemporalOffset(h.phase)','cloudBayerOffsets[h.phase % 16]!');
  await writeFile(root+'/CloudTemporalHistory.ts',historyBytes,{flag:'wx'});
  await writeFile(root+'/CloudTemporalParameters.ts',parameterBytes,{flag:'wx'});
  const hdr='src/render/features/postProcess/hdr/HdrScenePasses.ts';
  config.sourceFiles={ [history]:root+'/CloudTemporalHistory.ts', [parameters]:root+'/CloudTemporalParameters.ts', [hdr]:config.sourceFiles[hdr] };
  config.overrides.push('src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts','src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl');
  config.output='.tmp/.build/cloudHistoryGridSequence';config.evidence='.ai/subagents_tasks/2026-11-17/cloud-history-convergence/sequenceHistoryGrid';
  await writeFile('tools/cloudReview/historyGridSequenceConfig.json',JSON.stringify(config,null,2),{flag:'wx'});
}
await main();
