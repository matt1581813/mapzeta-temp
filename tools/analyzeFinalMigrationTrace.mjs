import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

/** Extract only bounded event details around measured gaps, without summing nested GC spans.
 * @param {string} configPath Existing run directory, artifact output and bounded event limit.
 * @returns {Promise<void>} Writes native GC phase/CPU-time evidence and same-frame numeric rows.
 * @throws Missing or inconsistent evidence; does not launch a browser or force GC.
 */
async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),analysis=JSON.parse(await readFile(resolve(c.directory,'native-analysis.json'),'utf8')),trace=JSON.parse(await readFile(resolve(c.directory,'native-trace.json'),'utf8'));
 const thread=analysis.realms.scene,events=trace.traceEvents.filter(e=>e.ph==='X'&&e.pid===thread.pid&&e.tid===thread.tid),rows=[];
 for(const phase of analysis.phases){const raw=JSON.parse(await readFile(resolve(c.directory,phase.phase+'-samples.json'),'utf8'));for(const gap of phase.gaps.events){if(gap.intervalMs<c.minimumGapMs)continue;const start=(gap.previousMs+phase.clockOffsetMs)*1000,end=(gap.nextMs+phase.clockOffsetMs)*1000;
   const top=events.filter(e=>e.ts<end&&e.ts+e.dur>start).sort((a,b)=>b.dur-a.dur).slice(0,c.maximumEventsPerGap).map(e=>({name:e.name,startRelativeMs:(e.ts-start)/1000,wallMs:e.dur/1000,cpuMs:e.tdur===undefined?null:e.tdur/1000,args:e.args}));
   const baseNames=['rafTimestampMs','frameCpuWallMs','submitCpuWallMs','serial','submitTimestampMs'];
   const nearby=[];for(let index=Math.max(0,gap.index-2);index<=Math.min(raw.frameCount-1,gap.index+2);index++){const fields={};for(let column=0;column<raw.columns;column++){const name=column<raw.objectOffset?baseNames[column]:raw.names[column-raw.objectOffset];fields[name]=raw.frames[index*raw.columns+column];}nearby.push({index,fields});}
   const sweepTasks=events.filter(e=>e.name==='CppGC.SweepInLowPriorityTask'&&e.ts<end&&e.ts+e.dur>start);
   rows.push({phase:phase.phase,...gap,lowPrioritySweepTasks:{count:sweepTasks.length,wallMs:sweepTasks.reduce((sum,e)=>sum+e.dur/1000,0),cpuMs:sweepTasks.reduce((sum,e)=>sum+(e.tdur??0)/1000,0),missingCpuCount:sweepTasks.filter(e=>e.tdur===undefined).length},topRecordedNativeEvents:top,nearbyFrames:nearby});
 }}
 const output={scope:'GC-only trace; missing scheduler/GPU events are uncollected, not absent. Overlap is not a unique application cause.',sceneThread:thread,rows};await writeFile(c.output,JSON.stringify(output,null,2)+'\n');console.log(JSON.stringify(rows.map(r=>({phase:r.phase,interval:r.intervalMs,gcSweep:r.sameThreadGcSweepUnionMs,top:r.topRecordedNativeEvents.slice(0,4).map(e=>({name:e.name,wall:e.wallMs,cpu:e.cpuMs}))})),null,2));
}
await main(process.argv[2]??'tools/finalMigrationTraceAnalysisConfig.json');
