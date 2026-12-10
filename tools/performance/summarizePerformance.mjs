/** Summarize stopped numeric samples using the original nearest-index percentile convention.
 * @param {number[]} values Actual milliseconds or native counts;not a live render buffer.
 * @returns {{samples:number,mean?:number,p95?:number,p99?:number,maximum?:number}} Empty or complete scalar summary.
 * @throws {Error} Native sorting/allocation failure;no samples are manufactured.
 */
export function summarizeValues(values){if(values.length===0)return {samples:0};const sorted=values.toSorted((a,b)=>a-b);return {samples:values.length,mean:values.reduce((a,b)=>a+b,0)/values.length,p95:sorted[Math.floor((sorted.length-1)*.95)],p99:sorted[Math.floor((sorted.length-1)*.99)],maximum:sorted.at(-1)};}
/** Summarize fixed numeric records without changing render observations or attributing pauses to GC.
 * Modification: Codex,2026-11-01 — use the declared successful-submit column,matching trace analysis;older recordings keep an explicitly labelled accepted-rAF fallback.
 * @param {{columns:number,frameCount:number,rawCount:number,names:string[],frames:number[],raw:number[],counts:number[],overflow:boolean,submitTimestampColumn?:number}} data Actual finite native/FramePipeline observation;the optional column identifies real accepted queue.submit entry time.
 * @returns {{fps:number|null,intervalClock:string,interval:object,cpuWall:object,submitWall:object,longTails:object,rawRaf:object,objects:object[],overflow:boolean}} Throughput with explicit clock,wall/interval percentiles,long-tail counts and separate per-type native creation/release statistics.
 * @throws {Error} Malformed observation;caller must retain the failed raw record.
 */
export function summarizePerformance(data){
 if(data.frames.length!==data.frameCount*data.columns||data.raw.length!==data.rawCount)throw new Error('Incomplete numeric performance capture');
 const intervals=[],wall=[],submit=[],raw=[],timestampColumn=data.submitTimestampColumn??0;
 for(let index=0;index<data.frameCount;index++){const offset=index*data.columns;wall.push(data.frames[offset+1]);submit.push(data.frames[offset+2]);if(index>0)intervals.push(data.frames[offset+timestampColumn]-data.frames[offset-data.columns+timestampColumn]);}
 for(let index=1;index<data.rawCount;index++)raw.push(data.raw[index]-data.raw[index-1]);
 const objectOffset=data.objectOffset??4,objects=data.names.map((name,column)=>{const perFrame=[];for(let index=0;index<data.frameCount;index++)perFrame.push(data.frames[index*data.columns+objectOffset+column]);return {type:name,total:data.counts[column],meanPerFrame:data.frameCount===0?null:data.counts[column]/data.frameCount,perFrame:summarizeValues(perFrame)};});
 return {frames:data.frameCount,fps:intervals.length===0?null:intervals.length*1000/intervals.reduce((sum,value)=>sum+value,0),intervalClock:data.submitTimestampColumn===undefined?'accepted rAF argument;not actual submit time':'actual successful GPUQueue.submit call entry',interval:summarizeValues(intervals),cpuWall:summarizeValues(wall),submitWall:summarizeValues(submit),longTails:{atLeast25ms:intervals.filter(value=>value>=25).length,atLeast50ms:intervals.filter(value=>value>=50).length},rawRaf:{...summarizeValues(raw),atLeast25ms:raw.filter(value=>value>=25).length,atLeast50ms:raw.filter(value=>value>=50).length},objects,overflow:data.overflow};
}
