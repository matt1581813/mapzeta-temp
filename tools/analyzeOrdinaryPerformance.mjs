import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {collectCompleteIntervals,clipIntervals,mergeIntervals,totalLength,MINOR_GC_EVENT_NAMES,MAJOR_GC_EVENT_NAME} from './performance/performanceStatistics.mjs';
import {summarizeValues} from './performance/summarizePerformance.mjs';

/** Locate one retained actual instant mark and its native thread identity.
 * @param {Array<{name:string,ph:string,pid:number,tid:number,ts:number}>} events Original Chrome trace events.
 * @param {string} name Required observer identity/window marker.
 * @returns {{pid:number,tid:number,ts:number}} Actual unique event,without a substituted host clock.
 * @throws {Error} Missing or ambiguous evidence.
 * @private
 */
function _mark(events,name){const found=events.filter(event=>event.ph==='I'&&event.name===name);assert.equal(found.length,1,name);return found[0];}

/** Summarize existing ordinary-Worker trace windows without injecting a per-frame observer or identifying garbage object types.
 * @param {string} configPath JSON with controls[{label,directory}] and summaryPath;each directory owns results.json/native-trace.json.
 * @returns {Promise<void>} SHA-bound scene-counter FPS,native Worker-rAF cadence,exact-thread GC,CPU/GPU/heap and all>=25ms native-rAF gaps.
 * @throws {Error} Incomplete run,lost trace,missing/ambiguous realm marks or actual evidence/output failure.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),report={scope:'Finite ordinary Worker controls;actual Scene counter FPS and native Worker-rAF intervals are distinct from GPU submit/physical presentation timing',controls:[],limitations:['One baseline/candidate pair cannot prove zero cost or rare-tail acceptance.','Whole-card GPU/VRAM include other applications.','GC temporal overlap does not identify reclaimed object types or establish causality.','Ordinary controls intentionally omit per-frame GPU factories,CPU frame-wall and final owner counters.']};
 for(const control of c.controls){const bytes=await readFile(resolve(control.directory,'results.json')),r=JSON.parse(bytes.toString('utf8'));assert.equal(r.status,'completed');assert.equal(r.trace.dataLossOccurred,false);const traceBytes=await readFile(resolve(control.directory,'native-trace.json')),events=JSON.parse(traceBytes.toString('utf8')).traceEvents,scene=_mark(events,'mapzeta.observer.scene.identity'),realms={scene,resource:_mark(events,'mapzeta.resource.identity'),main:_mark(events,'mapzeta.main.identity')},row={label:control.label,directory:control.directory,resultSha256:createHash('sha256').update(bytes).digest('hex'),traceSha256:createHash('sha256').update(traceBytes).digest('hex'),display:r.display,initializationMs:r.initializationMs,workerUrls:r.workerUrls,errors:r.errors,final:r.final,phases:[]};
  for(const phase of ['stationary','moving']){const left=_mark(events,'mapzeta.observer.'+phase+'.start'),right=_mark(events,'mapzeta.observer.'+phase+'.end'),start=left.ts/1000,end=right.ts/1000;assert.equal(left.pid,scene.pid);assert.equal(left.tid,scene.tid);assert.equal(right.pid,scene.pid);assert.equal(right.tid,scene.tid);const gc={};
   for(const [name,thread]of Object.entries(realms)){const minor=clipIntervals(collectCompleteIntervals(events,thread.pid,thread.tid,MINOR_GC_EVENT_NAMES),start,end),major=clipIntervals(collectCompleteIntervals(events,thread.pid,thread.tid,[MAJOR_GC_EVENT_NAME]),start,end),pauses=mergeIntervals([...minor,...major]),cpp=events.filter(event=>event.ph==='X'&&event.pid===thread.pid&&event.tid===thread.tid&&event.name.startsWith('CppGC.')&&event.ts/1000<end&&(event.ts+event.dur)/1000>start),cppAtomic=cpp.filter(event=>['CppGC.AtomicMark','CppGC.AtomicWeak','CppGC.AtomicSweep'].includes(event.name)).map(event=>({start:event.ts/1000,end:(event.ts+event.dur)/1000})),cppSweep=cpp.filter(event=>event.name.startsWith('CppGC.Sweep')).map(event=>({start:event.ts/1000,end:(event.ts+event.dur)/1000}));gc[name]={minor:minor.length,major:major.length,pauseUnionMs:totalLength(pauses),pauseIntervals:pauses,cppAtomicWorkUnionMs:totalLength(clipIntervals(mergeIntervals(cppAtomic),start,end)),cppSweepWorkUnionMs:totalLength(clipIntervals(mergeIntervals(cppSweep),start,end)),v8AndCppWorkUnionMs:totalLength(clipIntervals(mergeIntervals([...pauses,...cppAtomic,...cppSweep]),start,end)),largestCppEvents:cpp.toSorted((a,b)=>b.dur-a.dur).slice(0,15)};}
   const raf=events.filter(event=>event.ph==='X'&&event.pid===scene.pid&&event.tid===scene.tid&&event.name==='FireAnimationFrame'&&event.ts/1000>=start&&event.ts/1000<end).toSorted((a,b)=>a.ts-b.ts),intervals=[],gaps=[];
   for(let index=1;index<raf.length;index++){const a=raf[index-1].ts/1000,b=raf[index].ts/1000,interval=b-a;intervals.push(interval);if(interval>=25)gaps.push({previousMs:a,nextMs:b,intervalMs:interval,sameThreadV8GcOverlapMs:totalLength(clipIntervals(gc.scene.pauseIntervals,a,b))});}
   const p=r[phase],gpu=p.wholeCardGpu;row.phases.push({phase,windowMs:end-start,sceneCounterFps:p.frameCounterFps,nativeWorkerRaf:raf.length<2?{available:false,reason:'Native Worker-rAF events absent or insufficient;GC-only capture does not measure frame-interval tails.',count:raf.length,interval:{samples:0},atLeast25ms:null,atLeast50ms:null,gaps:null}:{available:true,count:raf.length,interval:summarizeValues(intervals),atLeast25ms:gaps.length,atLeast50ms:gaps.filter(gap=>gap.intervalMs>=50).length,gaps},gc,cpu:p.cpu,wholeCardGpu:summarizeValues(gpu.map(item=>item.gpuPercent)),wholeCardUsedMiB:summarizeValues(gpu.map(item=>item.usedMiB)),memoryBefore:p.memoryBefore,memoryAfter:p.memoryAfter});
  }
  report.controls.push(row);
 }
 await writeFile(c.summaryPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});for(const row of report.controls)for(const phase of row.phases)console.log(JSON.stringify({label:row.label,phase:phase.phase,fps:phase.sceneCounterFps,raf:phase.nativeWorkerRaf.interval,long25:phase.nativeWorkerRaf.atLeast25ms,long50:phase.nativeWorkerRaf.atLeast50ms,gc:{minor:phase.gc.scene.minor,major:phase.gc.scene.major,pauseUnionMs:phase.gc.scene.pauseUnionMs,cppAtomicWorkUnionMs:phase.gc.scene.cppAtomicWorkUnionMs,cppSweepWorkUnionMs:phase.gc.scene.cppSweepWorkUnionMs},gpu:phase.wholeCardGpu.mean}));
}
if(process.argv[1]===fileURLToPath(import.meta.url)){try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}}
