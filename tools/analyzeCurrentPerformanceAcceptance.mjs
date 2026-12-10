import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';
import {summarizeValues} from './performance/summarizePerformance.mjs';

/** @private Bind the result to its actual stored bytes. @param {Uint8Array} bytes Actual input. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Persist a complete offline result. @param {string} path Destination. @param {unknown} value Evidence. @returns {Promise<void>} Saved JSON. @throws Filesystem failure. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}

/** @private Summarize one disjoint interval group without turning its frame labels into a new timing source.
 * @param {number[]} values Actual submit intervals assigned by their ending frame. @returns {object} Timing/long-tail facts.
 */
function _intervals(values){return {intervals:values.length,fps:values.length===0?null:values.length*1000/values.reduce((sum,value)=>sum+value,0),...summarizeValues(values),atLeast25:values.filter(value=>value>=25).length,atLeast50:values.filter(value=>value>=50).length};}

/** @private Keep full-minute and actual motion/stop/transition distributions separate.
 * @param {object} raw Stopped accepted-submit rows and original segment labels.
 * @returns {object} Exhaustive disjoint groups;random stops are not completely ready stationary windows.
 */
function _motionGroups(raw){
 const minutes=Array.from({length:10},()=>[]),modes={moving:[],randomStop:[],transition:[]},column=raw.submitTimestampColumn;assert.equal(typeof column,'number');assert.equal(raw.motion.recordedFrames,raw.frameCount);assert.equal(raw.motion.overflow,false);
 for(let index=1;index<raw.frameCount;index++){const at=raw.frames[index*raw.columns+column],previous=raw.frames[(index-1)*raw.columns+column],interval=at-previous,minute=Math.min(9,Math.floor((at-raw.start)/60000));minutes[minute].push(interval);const label=raw.motion.frameLabels[index],before=raw.motion.frameLabels[index-1],segment=raw.motion.plan.segments[label],mode=label!==before?'transition':segment.moving?'moving':'randomStop';modes[mode].push(interval);}
 assert.equal(minutes.reduce((sum,values)=>sum+values.length,0),raw.frameCount-1);assert.equal(Object.values(modes).reduce((sum,values)=>sum+values.length,0),raw.frameCount-1);
 return {perMinute:minutes.map((values,index)=>({minute:index+1,..._intervals(values)})),modes:Object.fromEntries(Object.entries(modes).map(([name,values])=>[name,_intervals(values)])),rules:'Intervals belong to their ending frame;last over-deadline completion stays in minute10. Transition is the one interval crossing a segment label,not an invented duration. Random stops may still load resources and are not fullyready stationary.'};
}

/** @private Relate captured GC scopes to an actual long interval without treating nesting or overlap as causality.
 * @param {object[]} cpp Actual same-thread complete CppGC events. @param {object} gap Original accepted-submit gap.
 * @param {number} offsetMs Trace-to-Worker clock offset. @returns {object[]} Largest overlapping native scopes with explicit CPU-data limits.
 */
function _cppScopes(cpp,gap,offsetMs){const start=(gap.previousMs+offsetMs)*1000,end=(gap.nextMs+offsetMs)*1000;return cpp.filter(event=>event.ts<end&&event.ts+event.dur>start).toSorted((a,b)=>b.dur-a.dur).slice(0,12).map(event=>({name:event.name,startTraceMs:event.ts/1000,wallMs:event.dur/1000,threadCpuMs:event.tdur===undefined?null:event.tdur/1000,fullyInsideGap:event.ts>=start&&event.ts+event.dur<=end,overlapMs:(Math.min(end,event.ts+event.dur)-Math.max(start,event.ts))/1000}));}

/** @private Correlate actual nearby creation/explicit destruction with a gap;none of these are wire unregister counts.
 * @param {object} raw Stopped native factory counters. @param {number} index Actual gap ending row index.
 * @returns {object[]} Three real submissions on either side,including work outside draw encoding assigned by the recorder.
 */
function _nearby(raw,index){const result=[];for(let at=Math.max(0,index-2);at<=Math.min(raw.frameCount-1,index+2);at++){const offset=at*raw.columns;result.push({index:at,serial:raw.frames[offset+3],timestamp:raw.frames[offset+raw.submitTimestampColumn],objects:Object.fromEntries(raw.names.map((name,column)=>[name,raw.frames[offset+raw.objectOffset+column]]))});}return result;}

/** @private Convert immutable realm measurements without adding overlapping heap/backing/native categories.
 * @param {object} window Actual stopped window. @returns {object} Three explicit snapshots and observer allocation disclosure.
 */
function _memory(window){return {before:window.memoryBefore,after:window.memoryAfter,observerNumericBytes:window.observerNumericBytes,sceneBackingMinusObserverBytes:window.memoryAfter.scene.backingStorageSize-window.observerNumericBytes,scope:'UsedSize/totalSize/embedder/backing are separate metrics;do not sum them as process RSS. Numeric observer bytes are test storage,not product. Wholecard VRAM includes other applications.'};}

/** Analyze both already completed current-source long runs,retaining adverse timing and native-scope boundaries.
 * @param {string} configPath Completed progress,summary/report destinations and unchanged desktop references.
 * @returns {Promise<void>} Source-bound full metrics,per-minute/motion groups,object/pressure context and all long-tail evidence.
 * @throws Missing/changed/overflowed actual records or inconsistent timing;never reruns a workload or manufactures acceptance.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),progress=JSON.parse(await readFile(c.progress,'utf8'));assert.equal(progress.status,'completed');assert.equal(progress.runs.length,2);const summary={at:new Date().toISOString(),status:'measurements_completed_performance_notaccepted',scope:'Two fixed current492source fullprimary-display workloads,not a newpaired old/new experiment or universal GC/native cause',runs:[]};
 for(const row of progress.runs){assert.equal(row.attempts,1);assert.equal(row.exit.code,0);const bytes=await readFile(row.result),report=JSON.parse(bytes.toString('utf8')),directory=dirname(row.result),analysis=JSON.parse(await readFile(directory+'/native-analysis.json','utf8')),traceBytes=await readFile(directory+'/native-trace.json'),trace=JSON.parse(traceBytes.toString('utf8')).traceEvents;assert.equal(report.status,'completed');assert.equal(report.trace.dataLossOccurred,false);assert.equal(report.normalWorkerShutdown,true);assert.equal(report.workersClosedBeforeBrowserClose,true);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});
  const thread=analysis.realms.scene,cpp=trace.filter(event=>event.pid===thread.pid&&event.tid===thread.tid&&event.ph==='X'&&event.name.startsWith('CppGC.')),run={id:row.id,result:row.result,resultSha256:_sha(bytes),traceSha256:_sha(traceBytes),source:report.acceptedSource,display:report.display,window:report.nativeWindow,configuration:JSON.parse(await readFile(row.id==='twenty'?'tools/currentRendererTwentyPerformanceConfig.json':'tools/currentRendererHundredPerformanceConfig.json','utf8')),initializationMs:report.initializationMs,initializationReferenceMet:report.initializationMs<=c.initializationReferenceMs,phases:[],final:report.final,workers:report.workers,normalWorkerShutdown:report.normalWorkerShutdown,errors:report.errors,requestFailures:report.requestFailures};
  for(const name of ['stationary','moving']){const data=report[name],raw=JSON.parse(await readFile(directory+'/'+name+'-samples.json','utf8')),native=analysis.phases.find(value=>value.phase===name);assert.equal(raw.overflow,false);assert.equal(raw.frames.length,raw.frameCount*raw.columns);const gpu=summarizeValues(data.wholeCardGpu.map(value=>value.gpuPercent)),vram=summarizeValues(data.wholeCardGpu.map(value=>value.usedMiB)),tails=native.gaps.events.map(gap=>({...gap,cppScopes:_cppScopes(cpp,gap,native.clockOffsetMs),nearby:_nearby(raw,gap.index)}));
   const phase={name,frames:data.frames,fps:data.fps,interval:data.interval,longTails:data.longTails,cpuWall:data.cpuWall,submitWall:data.submitWall,browserCpu:data.cpu,gpu,wholeCardVramMiB:vram,memory:_memory(data),gc:Object.fromEntries(Object.entries(native.gc).map(([realm,gc])=>[realm,{minor:gc.minorCount,major:gc.majorCount,collectionsPerSecond:gc.collectionsPerSecond,pauseUnionMs:gc.pauseUnionMs,cppAtomicUnionMs:gc.cppAtomicUnionMs,cppPhases:gc.cppPhases}])),gaps:tails,zeroGcSweepOverlapTails:tails.filter(gap=>gap.sameThreadGcSweepUnionMs===0).length,objectsPerAcceptedFrame:data.objects,pressureRecoveryCount:raw.pressureRecoveryCount,pressureRecoveryOverflow:raw.pressureRecoveryOverflow,pressureRecoveries:raw.pressureRecoveries,references:{fpsAtLeast235:data.fps>=c.minimumDesktopFps,gpuMeanBelow60:gpu.mean<c.gpuReferenceLimit,stationaryNoAtLeast50:name==='stationary'?data.longTails.atLeast50ms===0:null,movingMaxBelow60:name==='moving'?data.interval.maximum<c.movingMaximumExclusiveMs:null}};
   if(name==='moving')phase.motion=_motionGroups(raw);run.phases.push(phase);
  }
  summary.runs.push(run);console.log(JSON.stringify({id:run.id,initializationMs:run.initializationMs,phases:run.phases.map(phase=>({name:phase.name,fps:phase.fps,max:phase.interval.maximum,tails:phase.longTails,gpuMean:phase.gpu.mean,sceneGcPerSecond:phase.gc.scene.collectionsPerSecond,pressureRecoveries:phase.pressureRecoveryCount}))}));
 }
 summary.limitations=['GC/sweep overlap is not proof of cause;no reclaimed object types or executing native call stacks are captured.','CppGC scopes are nested;do not sum their displayed wall/CPU durations. Partial-scope CPU is not the CPU duration inside a gap.','Per-frame factory counters include window resource preparation;destroy is not Dawn wire unregister.','No CPUallocation profile,physical scanout/ACK identity,continuous JSheap or mobile60FPS acceptance.','Oldlong/test budgets stayterminal. This cohort is current-source evidence,not a same-time paired comparison.'];await _json(c.summary,summary);
 const twenty=summary.runs.find(run=>run.id==='twenty'),hundred=summary.runs.find(run=>run.id==='hundred'),twentyMoving=twenty.phases.find(phase=>phase.name==='moving'),hundredMoving=hundred.phases.find(phase=>phase.name==='moving');
 const lines=['# 当前20/100层综合性能结果','','固定两项均完整结束，**综合性能未通过**；没有追加或重跑。实际主屏配置分别为'+summary.runs.map(run=>run.id+' '+run.display.physicalWidth+'×'+run.display.physicalHeight+'@'+run.display.refreshHz+'Hz').join('、')+'，真实全屏/Scene/Resource Worker/OffscreenCanvas/native rAF/submit。','','| 场景 | 加载秒 | 窗口 | FPS | p95/p99 ms | 最大 ms | ≥25/50 | 帧wall均值 ms | GPU均值% | Scene GC/秒 |','| --- | ---: | --- | ---: | --- | ---: | --- | ---: | ---: | ---: |'];
 for(const run of summary.runs)for(const phase of run.phases)lines.push(`| ${run.id==='twenty'?'20层UE HDR/TAA LOD18':'原100层10×10 LOD8'} | ${(run.initializationMs/1000).toFixed(3)} | ${phase.name} | ${phase.fps.toFixed(2)} | ${phase.interval.p95.toFixed(1)}/${phase.interval.p99.toFixed(1)} | ${phase.interval.maximum.toFixed(1)} | ${phase.longTails.atLeast25ms}/${phase.longTails.atLeast50ms} | ${phase.cpuWall.mean.toFixed(3)} | ${phase.gpu.mean.toFixed(2)} | ${phase.gc.scene.collectionsPerSecond.toFixed(3)} |`);
 lines.push('','两组恢复、GPU/request账本0、页面/WebGPU错误0、两真实Worker先正常关闭及trace无丢失均通过。20层加载'+(twenty.initializationMs/1000).toFixed(3)+'秒（原参照'+c.initializationReferenceMs/1000+'秒），移动最大'+twentyMoving.interval.maximum.toFixed(1)+'ms（原参照<'+c.movingMaximumExclusiveMs+'ms）；100层移动GPU'+hundredMoving.gpu.mean.toFixed(2)+'%/'+hundredMoving.fps.toFixed(2)+'FPS。详细逐项参照布尔结果保存在summary.json。','',`完整逐帧对象、三端GC/内存、CPU/GPU/显存、每分钟、随机移动/停止/转换、所有长尾与原生CppGC上下文见summary.json。20层${twentyMoving.zeroGcSweepOverlapTails}个、100层${hundredMoving.zeroGcSweepOverlapTails}个≥25ms间隔无同线程GC/sweep重叠；不能由旧Dawn结论代替本轮归因。`,'','20层已保存的Network分析见twentyLoadingNetworkSummary.json。网络跨度不是CPU时间或逐请求依赖的完整因果证明；需核对原URL区分及连接路径，不能直接称LOD或加载预算错误。','', '当前正式492产品/core未修改，私有SDK/core仍是已验收版本。只在测试工具补主机阶段及真实Worker关闭事件；beforeToolPatch保留原脚本。所有源/配置、原始samples/trace、失败和不利数据均留存。两项测量完成可关闭M14.3当前数据缺口；M14.5性能结论继续开放，首版目标保持active。','','## 下一步','','先用已保存数字行与native trace核对20层最大长间隔的CppGC/sweep实际范围、线程CPU可用性和邻帧对象/缓存回收量，再决定是否存在具体可修的创建/释放行为；100层同时保留GPU负载证据。不得把重叠当因果，不凭一次无复现继续追加同预算。','');
 await writeFile(c.report,lines.join('\n'));console.log('Current performance offline summary: '+c.summary);
}
try{await main(process.argv[2]??'tools/currentRendererPerformanceAnalysisConfig.json');}catch(error){console.error(error);process.exitCode=1;}
