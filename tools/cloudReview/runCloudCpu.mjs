import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

async function main() {
  const config=JSON.parse(await readFile('tools/cloudNoiseDecorrelation/config.json','utf8'));
  const review=process.argv[2] ? JSON.parse(await readFile(process.argv[2],'utf8')) : {};
  const entries=review.entries ?? [...config.cpuEntries,'tests/render/volume/cloudTemporal/temporal/CloudSamplingSchedule.test.mjs'];
  const stamp=new Date().toISOString().replaceAll(':','-');
  const evidence=(review.evidence ?? '.ai/subagents_tasks/2026-11-17/cloud-history-convergence')+'/cpu-'+stamp;
  await mkdir(evidence,{recursive:true});
  const compiled=await build({entryPoints:entries,outdir:review.output ?? '.tmp/.build/cloudHistoryCpu',outbase:'tests',bundle:true,format:'esm',platform:'node',target:'node24',loader:{'.wgsl':'text'},alias:config.aliases,metafile:true});
  const results=[];
  for(const [file,output] of Object.entries(compiled.metafile.outputs)) {
    if(!output.entryPoint)continue;
    const run=spawnSync(process.execPath,['--max-old-space-size=1024','--test','--test-concurrency=1',file],{windowsHide:true,timeout:60000,maxBuffer:1024*1024,encoding:'utf8'});
    await writeFile(evidence+'/'+path.basename(file)+'.log',run.stdout+run.stderr);
    results.push({file,exitCode:run.status,error:run.error?.message});
    console.log(path.basename(file)+': '+run.status);
    if(run.status!==0){console.log(run.stdout+run.stderr);break;}
  }
  await writeFile(evidence+'/results.json',JSON.stringify(results,null,2));
  if(results.some(row=>row.exitCode!==0))process.exitCode=1;
}
await main();
