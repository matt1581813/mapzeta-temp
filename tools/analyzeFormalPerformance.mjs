import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {summarizeSubmitIntervals} from './performance/summarizeSubmitIntervals.mjs';
import {summarizeValues} from './performance/summarizePerformance.mjs';

/** @private Resolve the actual retained child result printed by the finite controller. */
async function _result(log){const value=await readFile(log,'utf8'),path=value.trim().split(/\r?\n/).at(-1).split(': ').slice(1).join(': ');return path.replaceAll('\\','/');}
/** @private Count fully contained,non-nested native sweep scopes;CPU is a lower bound when boundary scopes are partial. */
function _sweepCpu(events,thread,start,end){const scopes=events.filter(event=>event.pid===thread.pid&&event.tid===thread.tid&&event.ph==='X'&&['CppGC.IncrementalSweep','CppGC.SweepOnAllocation'].includes(event.name)&&event.ts>=start&&event.ts+event.dur<=end).sort((left,right)=>left.ts-right.ts||right.dur-left.dur),selected=[];let until=-Infinity;for(const event of scopes){if(event.ts<until)continue;selected.push(event);until=event.ts+event.dur;}return {scopes:selected.length,wallMs:selected.reduce((sum,event)=>sum+event.dur/1000,0),threadCpuMs:selected.reduce((sum,event)=>sum+(event.tdur??0)/1000,0),missingCpuScopes:selected.filter(event=>event.tdur===undefined).length,events:selected};}
/** @private Separate physical/frame timing,heap components and the known test numeric allocation. */
function _memory(phase){const scene=phase.memoryAfter.scene,resource=phase.memoryAfter.resource,main=phase.memoryAfter.main;return {scene,resource,main,observerNumericBytes:phase.observerNumericBytes,sceneBackingMinusObserverBytes:scene.backingStorageSize-phase.observerNumericBytes,note:'Used/reserved/embedder/backing are separate native metrics;the deducted numeric arrays belong to the observer,not production.'};}

/** Apply frozen desktop references to the complete five-profile measurements and retain native tail evidence.
 * @param {string} configPath Completed controller,finite acceptance references and new summary path.
 * @returns {Promise<void>} All profiles,actual submit metrics and every adverse interval;not a claim of a universal stall cause.
 * @throws {Error} Missing/inconsistent actual evidence;failed performance criteria are reported explicitly without discarding samples.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),progress=JSON.parse(await readFile(c.progress,'utf8'));assert.equal(progress.status,'completed');assert.equal(progress.completed.length,5);const profiles=[];
 for(const row of progress.completed){
  const path=await _result(row.log),directory=dirname(path),report=JSON.parse(await readFile(path,'utf8')),analysis=JSON.parse(await readFile(directory+'/native-analysis.json','utf8')),trace=JSON.parse(await readFile(directory+'/native-trace.json','utf8')).traceEvents;assert.equal(report.status,'completed');assert.equal(report.trace.dataLossOccurred,false);const windows=[];
  for(const phase of ['stationary','moving']){
   const data=report[phase],raw=JSON.parse(await readFile(directory+'/'+phase+'-samples.json','utf8')),actual=summarizeSubmitIntervals(raw),native=analysis.phases.find(item=>item.phase===phase);assert.equal(actual.available,true);const gpu=summarizeValues(data.wholeCardGpu.map(item=>item.gpuPercent)),vram=summarizeValues(data.wholeCardGpu.map(item=>item.usedMiB)),tails=[];
   for(const gap of native.gaps.events){const start=(gap.previousMs+native.clockOffsetMs)*1000,end=(gap.nextMs+native.clockOffsetMs)*1000,sweep=_sweepCpu(trace,analysis.realms.scene,start,end);tails.push({...gap,nativeSweep:sweep,scope:'Actual same-thread native sweep CPU;object class and GPU-service causality are not inferred.'});}
   const checks={fps:actual.fps>=c.minimumFps,gpuMeanBelowLimit:gpu.mean<c.maximumGpuPercent,maximumInterval:actual.interval.maximum<(phase==='stationary'?c.staticMaximumIntervalMs:c.movingMaximumIntervalMs),realMovingImageRequests:phase==='stationary'||data.networkRequests>0};
   windows.push({phase,actualSubmit:actual,acceptedRaf:{fps:data.fps,interval:data.interval,longTails:data.longTails},cpuWall:data.cpuWall,submitWall:data.submitWall,processCpu:data.cpu,wholeCardGpu:gpu,wholeCardVramMiB:vram,memory:_memory(data),networkRequests:data.networkRequests,objects:data.objects,gc:{scene:native.gc.scene,resource:native.gc.resource,main:native.gc.main},tails,checks,accepted:Object.values(checks).every(Boolean)});
  }
  const initializationAccepted=report.initializationMs<c.maximumInitializationMs;profiles.push({profile:row.name,result:path,display:report.display,initializationMs:report.initializationMs,initializationAccepted,initialPreparation:report.initialPreparation,windows,final:report.final,errors:report.errors,traceSha256:analysis.traceSha256,accepted:initializationAccepted&&windows.every(item=>item.accepted)});
 }
 const summary={status:'measured',performanceAccepted:profiles.every(item=>item.accepted),references:c,profiles,remaining:['Ten-minute seeded random native trajectory is not a substitute for the failed sixty-second reference.','Native CPU stack/object-class attribution for heavy CppGC sweep events remains required before any causal product patch.','DXGI call cadence from the separate short trace is not per-frame physical presentation feedback.']};await writeFile(c.output,JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({performanceAccepted:summary.performanceAccepted,profiles:profiles.map(p=>({profile:p.profile,initializationMs:p.initializationMs,accepted:p.accepted,windows:p.windows.map(w=>({phase:w.phase,fps:w.actualSubmit.fps,maximum:w.actualSubmit.interval.maximum,longTails:w.actualSubmit.longTails,cpu:w.processCpu.hostNormalizedPercent,gpu:w.wholeCardGpu.mean,requests:w.networkRequests,accepted:w.accepted,largestTail:w.tails.toSorted((a,b)=>b.intervalMs-a.intervalMs).slice(0,1).map(x=>({intervalMs:x.intervalMs,cppSweepWallMs:x.nativeSweep.wallMs,cppSweepCpuMs:x.nativeSweep.threadCpuMs}))}))}))},null,2));
}
try{await main(process.argv[2]??'tools/formalPerformanceAnalysisConfig.json');}catch(error){console.error(error);process.exitCode=1;}
