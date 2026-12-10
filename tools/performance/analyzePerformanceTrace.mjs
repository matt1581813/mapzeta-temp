import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {mergeIntervals,clipIntervals,totalLength,collectCompleteIntervals,MINOR_GC_EVENT_NAMES,MAJOR_GC_EVENT_NAME,INCREMENTAL_GC_EVENT_NAME} from './performanceStatistics.mjs';
import {summarizeValues} from './summarizePerformance.mjs';

/** @private Require one actual instant marker;absence and duplicate realms cannot become zero GC. */
function _marker(events,name){const matches=events.filter(event=>event.ph==='I'&&event.name===name);assert.equal(matches.length,1,name);return matches[0];}
/** @private Select only this exact process/thread;same-process Workers are separate GC owners. */
function _sameThread(event,thread){return event.pid===thread.pid&&event.tid===thread.tid;}
/** @private Preserve original clipped disjoint-union pause arithmetic. */
function _overlap(intervals,start,end){return totalLength(clipIntervals(mergeIntervals(intervals),start,end));}
/** @private Summarize actual native invocation timestamps;these are not physical scanout timestamps. */
function _invocations(events){const ordered=events.toSorted((left,right)=>left.ts-right.ts),intervals=[];for(let index=1;index<ordered.length;index++)intervals.push((ordered[index].ts-ordered[index-1].ts)/1000);return {count:ordered.length,interval:summarizeValues(intervals),wall:summarizeValues(ordered.filter(event=>event.dur!==undefined).map(event=>event.dur/1000)),threadCpu:summarizeValues(ordered.filter(event=>event.tdur!==undefined).map(event=>event.tdur/1000))};}
/** @private Report original V8 collection events,root timeline events and CppGC phases separately. */
function _gc(events,thread,start,end){
 const complete=events.filter(event=>_sameThread(event,thread)&&event.ph==='X'),minor=collectCompleteIntervals(complete,thread.pid,thread.tid,MINOR_GC_EVENT_NAMES),major=collectCompleteIntervals(complete,thread.pid,thread.tid,[MAJOR_GC_EVENT_NAME]),incremental=collectCompleteIntervals(complete,thread.pid,thread.tid,[INCREMENTAL_GC_EVENT_NAME]);
 const clippedMinor=clipIntervals(minor,start,end),clippedMajor=clipIntervals(major,start,end),root=complete.filter(event=>['MinorGC','MajorGC'].includes(event.name)&&event.ts/1000<end&&(event.ts+event.dur)/1000>start),cpp=complete.filter(event=>event.name.startsWith('CppGC.')&&event.ts/1000<end&&(event.ts+event.dur)/1000>start),cppAtomic=cpp.filter(event=>['CppGC.AtomicMark','CppGC.AtomicWeak','CppGC.AtomicSweep'].includes(event.name)),sweep=complete.filter(event=>event.name.startsWith('CppGC.Sweep')||(event.name==='ThreadControllerImpl::RunTask'&&event.args?.src_file?.includes('cppgc-internal/sweeper.cc'))).map(event=>({start:event.ts/1000,end:(event.ts+event.dur)/1000}));
 const phases=new Map();for(const event of cpp)phases.set(event.name,(phases.get(event.name)??0)+1);
 return {minorCount:clippedMinor.length,majorCount:clippedMajor.length,collectionsPerSecond:(clippedMinor.length+clippedMajor.length)/(end-start)*1000,minorMs:totalLength(mergeIntervals(clippedMinor)),majorMs:totalLength(mergeIntervals(clippedMajor)),pauseUnionMs:_overlap([...minor,...major],start,end),incrementalUnionMs:_overlap(incremental,start,end),rootTimeline:{minorCount:root.filter(event=>event.name==='MinorGC').length,majorCount:root.filter(event=>event.name==='MajorGC').length,wall:summarizeValues(root.map(event=>event.dur/1000)),netReclaimedBytes:root.reduce((sum,event)=>sum+(event.args?.usedHeapSizeBefore??0)-(event.args?.usedHeapSizeAfter??0),0),events:root},cppPhases:[...phases].map(([name,count])=>({name,count})),cppAtomicUnionMs:_overlap(cppAtomic.map(event=>({start:event.ts/1000,end:(event.ts+event.dur)/1000})),start,end),pauseIntervals:mergeIntervals([...minor,...major,...sweep])};
}
/** @private Retain every qualifying interval and its same-thread evidence;overlap alone is not causal attribution. */
function _gaps(raw,offset,pauses,sceneEvents,gpuEvents){
 const column=raw.submitTimestampColumn??0,rows=[];
 for(let index=1;index<raw.frameCount;index++){
  const previous=raw.frames[(index-1)*raw.columns+column],next=raw.frames[index*raw.columns+column],interval=next-previous;if(interval<25)continue;
  const start=previous+offset,end=next+offset,overlaps=sceneEvents.filter(event=>event.ts/1000<end&&(event.ts+(event.dur??0))/1000>start);
  rows.push({index,serial:raw.frames[index*raw.columns+3],previousMs:previous,nextMs:next,intervalMs:interval,sameThreadGcSweepUnionMs:_overlap(pauses,start,end),sceneTasks:overlaps.filter(event=>event.name==='ThreadControllerImpl::RunTask').toSorted((left,right)=>right.dur-left.dur).slice(0,12),gpuTasks:gpuEvents.filter(event=>event.ts/1000<end&&(event.ts+event.dur)/1000>start).toSorted((left,right)=>right.dur-left.dur).slice(0,12)});
 }
 return {clock:raw.submitTimestampColumn===undefined?'accepted rAF argument;not actual submit time':'actual successful GPUQueue.submit call entry',thresholdMs:25,events:rows,causality:'Temporal overlap is evidence only;no GC/native wait cause is inferred here.'};
}

/** Analyze one complete native trace and the stopped numeric windows from its exact run.
 * @param {string} directory Retained run containing native-trace.json and initialization/stationary/moving-samples.json.
 * @param {{trace:{dataLossOccurred:boolean},stationary?:{observerNumericBytes:number},display:{physicalWidth:number,physicalHeight:number}}} report Actual native trace completion and physical display facts from this run.
 * @param {readonly string[]} phaseNames Host-declared retained sample windows;ordinary two-window probe controls omit initialization samples.
 * @returns {Promise<{traceSha256:string,realms:object,phases:object[],limitations:string[]}>} Exact-thread GC,real submit-gap overlap and native presentation-call evidence;no object-type or scanout inference.
 * @throws {Error} Lost native events,missing/ambiguous markers,mismatched clocks or actual input/output failures;failed evidence remains retained.
 * Modification: Codex,2026-10-31 — reuse the same GC/submit-gap arithmetic for the finite GPU-factory control windows.
 */
export async function analyzePerformanceTrace(directory,report,phaseNames=['initialization','stationary','moving']){
 assert.equal(report.trace.dataLossOccurred,false,'GC exclusion needs a complete native trace');
 const bytes=await readFile(resolve(directory,'native-trace.json')),events=JSON.parse(bytes.toString('utf8')).traceEvents,sceneMark=_marker(events,'mapzeta.initialization.start'),resourceMark=_marker(events,'mapzeta.resource.identity'),mainMark=_marker(events,'mapzeta.main.identity'),realms={scene:{pid:sceneMark.pid,tid:sceneMark.tid},resource:{pid:resourceMark.pid,tid:resourceMark.tid},main:{pid:mainMark.pid,tid:mainMark.tid}};
 const threads=events.filter(event=>event.ph==='M'&&event.name==='thread_name'),gpu=threads.find(event=>event.args?.name==='CrGpuMain'),sceneEvents=events.filter(event=>_sameThread(event,realms.scene)&&event.ph==='X'),gpuEvents=gpu===undefined?[]:events.filter(event=>_sameThread(event,gpu)&&event.ph==='X'),phases=[];
 for(const phase of phaseNames){
  const raw=JSON.parse(await readFile(resolve(directory,phase+'-samples.json'),'utf8')),left=_marker(events,'mapzeta.'+phase+'.start'),right=_marker(events,'mapzeta.'+phase+'.end');assert.ok(_sameThread(left,realms.scene)&&_sameThread(right,realms.scene));assert.equal(raw.overflow,false);assert.equal(raw.frames.length,raw.columns*raw.frameCount);assert.ok(Math.abs(left.args.data.startTime-raw.start)<.001);assert.ok(Math.abs(right.args.data.startTime-raw.recordedEnd)<.001);
  const start=left.ts/1000,end=right.ts/1000,offset=start-raw.start,residual=(end-raw.recordedEnd)-offset;assert.ok(Math.abs(residual)<.2,'Same-realm trace clock must stay aligned');
  const scene=_gc(events,realms.scene,start,end),resource=_gc(events,realms.resource,start,end),main=_gc(events,realms.main,start,end),windowEvents=events.filter(event=>event.ts/1000>=start&&event.ts/1000<end);
  phases.push({phase,windowMs:end-start,clockOffsetMs:offset,clockResidualMs:residual,gc:{scene,resource,main},nativeWorkerRaf:_invocations(sceneEvents.filter(event=>event.name==='FireAnimationFrame'&&event.ts/1000>=start&&event.ts/1000<end)),gaps:_gaps(raw,offset,scene.pauseIntervals,sceneEvents,gpuEvents),presentationCalls:{scope:'Native call cadence,not completed display presentation or ACK latency',dxgi:_invocations(windowEvents.filter(event=>event.name==='DXGISwapChainImageBacking::Present')),dcomp:_invocations(windowEvents.filter(event=>event.name==='DCompPresenter::Present')),vizSwap:_invocations(windowEvents.filter(event=>event.name==='SkiaRenderer::SwapBuffers'))},observerNumericBytes:raw.observerNumericBytes,bufferAllocations:raw.bufferAllocations});
 }
 const analysis={traceSha256:createHash('sha256').update(bytes).digest('hex'),dataLossOccurred:false,realms,threads,phases,limitations:['JS creation and explicit destroy are not Dawn wire unregister counts.','GC root/phase durations and frame gaps do not identify reclaimed object types or establish causality.','DXGI/DComp/Skia call intervals are not physical scanout feedback;same-submit-to-present/ACK identity remains unproven.','Fixed observer numeric storage is test memory and must be reported separately from production backing storage.']};
 await writeFile(resolve(directory,'native-analysis.json'),JSON.stringify(analysis,null,2)+'\n',{flag:'wx'});return analysis;
}
