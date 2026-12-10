import {summarizeValues} from './summarizePerformance.mjs';

/** Summarize actual native WebGL Scene.render returns without calling them WebGPU submits.
 * @param {{frameCount:number,columns:number,timestampColumn:number,objectOffset:number,frames:number[],names:string[],counts:number[],overflow:boolean,intervalClock:string}} data Stopped flat native frame rows and named WebGL factory/delete-call observations.
 * @returns {object} Actual renderer cadence/CPU/native counts;GPU submit wall and physical presentation remain unmeasured.
 * @throws {Error} Incomplete or overflowing stopped observations.
 */
export function summarizeNativeCesium(data){
  if(data.overflow||data.frames.length!==data.columns*data.frameCount)throw new Error('Incomplete native Cesium frame capture');const intervals=[],wall=[];
  for(let index=0;index<data.frameCount;index++){const offset=index*data.columns;wall.push(data.frames[offset+1]);if(index!==0)intervals.push(data.frames[offset+data.timestampColumn]-data.frames[offset-data.columns+data.timestampColumn]);}
  const objects=data.names.map((type,column)=>{const values=[];for(let index=0;index<data.frameCount;index++)values.push(data.frames[index*data.columns+data.objectOffset+column]);return {type,total:data.counts[column],perFrame:summarizeValues(values)};});
  return {frames:data.frameCount,intervalClock:data.intervalClock,fps:intervals.length===0?null:intervals.length*1000/intervals.reduce((sum,value)=>sum+value,0),interval:summarizeValues(intervals),renderCpuWall:summarizeValues(wall),longTails:{atLeast25ms:intervals.filter(value=>value>=25).length,atLeast50ms:intervals.filter(value=>value>=50).length},objects,observerNumericBytes:data.observerNumericBytes,limitations:['Native Scene.render return cadence is not GPU submit or compositor presentation.','WebGL factory/delete calls are not Dawn object creates/unregisters.']};
}
