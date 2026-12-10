import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {getHeapStatistics} from 'node:v8';
import {build} from 'esbuild';
const exec=promisify(execFile);

/** Compare complete production history buffers and actual compositor pixels from the two retained component reports.
 * @private
 * @param {object} baseline Four actual HDR/Off-TAA component outcomes from frozen product source.
 * @param {object} candidate Same fixture and outcomes from the working candidate.
 * @returns {object[]} Per-profile byte counts and maximum display error;all six native history buffers must be identical.
 * @throws An absent/different native history or display error beyond the existing1byte gate.
 */
function _compare(baseline,candidate){
  const comparisons=[];
  for(let index=0;index<baseline.runs.length;index++){
    const a=baseline.runs[index],b=candidate.runs[index];assert.equal(a.pipeline,b.pipeline);assert.equal(a.taa,b.taa);
    let maximum=0;assert.equal(a.displayPixels.length,b.displayPixels.length);
    for(let pixel=0;pixel<a.displayPixels.length;pixel++)maximum=Math.max(maximum,Math.abs(a.displayPixels[pixel]-b.displayPixels[pixel]));
    assert.ok(maximum<=1,'Original display-byte gate: '+a.pipeline+'/'+a.taa+' = '+maximum);
    let historyBytes=0;
    if(a.taa){assert.equal(a.actual.historyBytes.length,6);assert.equal(b.actual.historyBytes.length,6);for(let target=0;target<6;target++){assert.deepEqual(b.actual.historyBytes[target],a.actual.historyBytes[target],a.pipeline+' history target '+target);historyBytes+=a.actual.historyBytes[target].length;}}
    comparisons.push({pipeline:a.pipeline,taa:a.taa,displayBytes:a.displayPixels.length,maximumDisplayDifference:maximum,identicalHistoryBytes:historyBytes,baselinePasses:(a.actual.stableAfter.passes-a.actual.stableBefore.passes)/24,candidatePasses:(b.actual.stableAfter.passes-b.actual.stableBefore.passes)/24});
  }
  return comparisons;
}

/** Execute only the frozen affected checks and four finite native functional gates,without a performance loop.
 * @param {string} configPath Local output,three CPU suites,two source variants and150second child deadline.
 * @returns {Promise<void>} Retained commands/logs,byte comparisons,progress and explicit finite-budget completion.
 * @throws Any source/build/type/native/pixel/retirement failure;no failed GPU gate is automatically retried.
 */
async function main(configPath){
  assert.ok(getHeapStatistics().heap_size_limit<=2304*1024*1024,'Use --max-old-space-size=2048');process.env.NODE_OPTIONS='--max-old-space-size=2048';
  const config=JSON.parse(await readFile(configPath,'utf8')),budgetPath=resolve(config.outputDirectory,'budget.json'),budget=JSON.parse(await readFile(budgetPath,'utf8'));
  assert.equal(budget.status,'prepared');assert.equal(budget.startedGpuGates,0);assert.equal(config.maximumGpuGates,4);
  const out=resolve(config.outputDirectory,'runs',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(out,{recursive:true});
  const report={status:'running',pid:process.pid,checks:[],gates:[],scope:'Offline function/identity/pass-count only;no FPS or tail acceptance'};
  Object.assign(budget,{status:'running',pid:process.pid,outputDirectory:out});await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
  try{
    for(const project of ['tsconfig.main.json','tsconfig.render.json','tsconfig.resource.json','tsconfig.tests.json']){
      const result=await exec(process.execPath,['--max-old-space-size=2048','node_modules/typescript/bin/tsc','--project',project,'--noEmit'],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});report.checks.push({project,status:'passed',stdout:result.stdout,stderr:result.stderr});
    }
    const built=await build({entryPoints:config.unitEntries,outdir:config.unitOutputDirectory,outbase:'tests',bundle:true,platform:'node',format:'esm',target:'node22',packages:'external',loader:{'.wgsl':'text'},metafile:true});
    const unit=await exec(process.execPath,['--max-old-space-size=2048','--test','--test-concurrency=2',...Object.keys(built.metafile.outputs)],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});await writeFile(resolve(out,'unit.stdout.log'),unit.stdout);await writeFile(resolve(out,'unit.stderr.log'),unit.stderr);report.checks.push({unit:'affected-postprocess',status:'passed'});
    const gates=[['hdr','baseline','tools/runTemporalHdrAcceptance.mjs',config.baselineConfig],['hdr','candidate','tools/runTemporalHdrAcceptance.mjs',config.candidateConfig],['owner','baseline','tools/runTemporalOwnerAcceptance.mjs',config.baselineConfig],['owner','candidate','tools/runTemporalOwnerAcceptance.mjs',config.candidateConfig]];
    for(const [kind,variant,script,input] of gates){
      const gpu=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true});assert.ok(Number(gpu.stdout.trim().split(',')[0])<60,'GPU busy;remaining gates are not started');
      budget.startedGpuGates++;await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
      const gate={kind,variant,command:[process.execPath,'--max-old-space-size=2048',script,input],entryGpu:gpu.stdout.trim(),status:'running'};report.gates.push(gate);await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log('Starting '+kind+'/'+variant);
      let result;
      try{result=await exec(process.execPath,['--max-old-space-size=2048',script,input],{windowsHide:true,timeout:config.childDeadlineMs,maxBuffer:1024*1024});}
      catch(error){await writeFile(resolve(out,kind+'-'+variant+'.stdout.log'),error.stdout??'');await writeFile(resolve(out,kind+'-'+variant+'.stderr.log'),error.stderr??'');gate.status='failed';throw error;}
      await writeFile(resolve(out,kind+'-'+variant+'.stdout.log'),result.stdout);await writeFile(resolve(out,kind+'-'+variant+'.stderr.log'),result.stderr);
      const prefix=kind==='hdr'?'Temporal HDR acceptance: ':'Ordinary temporal owner acceptance: ',line=result.stdout.split(/\r?\n/).find(line=>line.startsWith(prefix));assert.ok(line,'Actual child report path');gate.resultsPath=line.slice(prefix.length).trim();gate.status='passed';console.log('Completed '+kind+'/'+variant);
      if(kind==='hdr'&&variant==='candidate'){
        const a=JSON.parse(await readFile(report.gates[0].resultsPath,'utf8')),b=JSON.parse(await readFile(gate.resultsPath,'utf8'));report.componentComparison=_compare(a,b);await writeFile(resolve(out,'componentComparison.json'),JSON.stringify(report.componentComparison,null,2)+'\n');
      }
      await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');
    }
    report.status='passed';
  }catch(error){report.status='failed';report.failure=String(error.stack??error);if(error.stdout!==undefined)await writeFile(resolve(out,'failure.stdout.log'),error.stdout);if(error.stderr!==undefined)await writeFile(resolve(out,'failure.stderr.log'),error.stderr);process.exitCode=1;}
  finally{budget.status=report.status;await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({status:report.status,failure:report.failure,out}));}
}

await main(process.argv[2]??'tools/temporalDisplayFusionConfig.json');
