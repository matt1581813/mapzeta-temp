import assert from 'node:assert/strict';
import {summarizeValues} from './summarizePerformance.mjs';

/** Summarize real successful queue.submit entry intervals,independently of the rAF timestamp arguments.
 * @param {{submitTimestampColumn?:number,columns:number,frameCount:number,frames:number[]}} data Stopped numeric capture;older records may not have the native-submit column.
 * @returns {{available:boolean,reason?:string,fps?:number,interval?:object,longTails?:{atLeast25ms:number,atLeast50ms:number}}} Actual submit cadence or explicitly unavailable;never a substituted rAF clock.
 * @throws {Error} Inconsistent or nonmonotonic native records.
 */
export function summarizeSubmitIntervals(data){
 if(data.submitTimestampColumn===undefined)return {available:false,reason:'This retained record predates actual successful-submit timestamps'};
 assert.equal(data.frames.length,data.columns*data.frameCount);const intervals=[];
 for(let index=1;index<data.frameCount;index++){const interval=data.frames[index*data.columns+data.submitTimestampColumn]-data.frames[(index-1)*data.columns+data.submitTimestampColumn];assert.ok(interval>0,'Successful submit timestamps must advance');intervals.push(interval);}
 return {available:true,fps:intervals.length===0?undefined:intervals.length*1000/intervals.reduce((sum,value)=>sum+value,0),interval:summarizeValues(intervals),longTails:{atLeast25ms:intervals.filter(value=>value>=25).length,atLeast50ms:intervals.filter(value=>value>=50).length}};
}
