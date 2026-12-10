/** Return nearest-rank timing statistics from actual finite samples.
 * @param {number[]} values Nonempty finite timings received from the validated result boundary.
 * @returns {{count:number,mean:number,p50:number,p95:number,p99:number,max:number}} Sorted statistics in the input unit.
 * @throws {RangeError} Empty/nonfinite input cannot represent a measurement.
 */
export function statistics(values){if(values.length===0||values.some(value=>!Number.isFinite(value)))throw new RangeError('Timing samples must be nonempty and finite');const sorted=[...values].sort((a,b)=>a-b),count=sorted.length;return {count,mean:sorted.reduce((sum,value)=>sum+value,0)/count,p50:sorted[Math.ceil(count*.5)-1],p95:sorted[Math.ceil(count*.95)-1],p99:sorted[Math.ceil(count*.99)-1],max:sorted[count-1]};}
/** Summarize and validate a detached real Worker window; missing data is a failure.
 * @param {{name:string,frames:number,warmupFrames:number,columns:string[],rows:number[],gpu:{state:string,frameCount:number,droppedFrameCount:number,droppedPassCount:number,boundaryCopyCount:number,mapCount:number,frames:Array<{sourceFrameNumber:number,passCount:number,droppedPassCount:number,frameSpanMilliseconds:number,passes:Array<{label:string,type:string,durationMilliseconds:number}>}>}}} window Actual query/readback and CPU-frame rows.
 * @returns {{name:string,passed:boolean,failures:string[],fps:number,intervalMs:object,cpuRenderWallMs:object,gpuSpanMs:object,gpuSumMs:object,passes:object[],categories:object[],bsm:object,startEpochMs:number,endEpochMs:number}} Cost report with retained failures.
 * @throws {Error} Incomplete frame shape or unavailable hardware query results.
 */
export function summarize(window){
 const {gpu,frames,warmupFrames,columns}=window,width=columns.length;
 if(window.rows.length!==(frames+warmupFrames)*width||gpu.state!=='complete'||gpu.frameCount!==frames)throw new Error('Incomplete real timestamp/frame rows');
 const failures=[],passes=new Map(),categories=new Map(),intervals=[],cpu=[],spans=[],sums=[];let bsmFrames=0;
 if(gpu.droppedFrameCount||gpu.droppedPassCount||gpu.boundaryCopyCount!==1||gpu.mapCount!==1)failures.push('Query overflow or boundary readback count changed');
 for(let index=0;index<frames;index++){
  const offset=(warmupFrames+index)*width,row=window.rows,frame=gpu.frames[index];
  if(index)intervals.push(row[offset]-row[offset-width]);cpu.push(row[offset+1]);
  if(row[offset+3]!==row[offset+2]+1||row[offset+6]!==1||row[offset+7]!==1||row[offset+8]!==1||row[offset+9]!==0)failures.push('Original encoder/submit/borrow/serial/queue contract at frame '+index);
  if(frame.sourceFrameNumber!==row[offset+3]||frame.passCount!==row[offset+4]+row[offset+5]||frame.droppedPassCount)failures.push('GPU/source/pass count join at frame '+index);
  if(frame.frameSpanMilliseconds===null||!Number.isFinite(frame.frameSpanMilliseconds))throw new Error('Missing GPU frame span '+index);spans.push(frame.frameSpanMilliseconds);
  let sum=0,hasBsm=false;const categorySums=new Map();
  for(const pass of frame.passes){
   if(pass.durationMilliseconds===null||!Number.isFinite(pass.durationMilliseconds)||pass.durationMilliseconds<0)throw new Error('Missing GPU pass duration at frame '+index);
   const key=pass.type+':'+pass.label;let record=passes.get(key);if(record===undefined){record={label:pass.label,type:pass.type,category:_category(pass.label),values:[],frameCount:0,lastFrame:-1};passes.set(key,record);}record.values.push(pass.durationMilliseconds);if(record.lastFrame!==index){record.frameCount++;record.lastFrame=index;}
   const category=record.category;categorySums.set(category,(categorySums.get(category)??0)+pass.durationMilliseconds);sum+=pass.durationMilliseconds;if(category==='BSM')hasBsm=true;
  }
  if(hasBsm)bsmFrames++;sums.push(sum);
  for(const category of ['cloudColor','BSM','skyAtmosphere','ground','display','other']){let values=categories.get(category);if(values===undefined){values=[];categories.set(category,values);}values.push(categorySums.get(category)??0);}
 }
 const first=warmupFrames*width,last=(warmupFrames+frames-1)*width;
 return {name:window.name,passed:failures.length===0,failures,fps:(frames-1)*1000/(window.rows[last]-window.rows[first]),fpsDefinition:'95 intervals between first/last of 96 original native rAF samples',intervalMs:{...statistics(intervals),atLeast25ms:intervals.filter(value=>value>=25).length,atLeast50ms:intervals.filter(value=>value>=50).length},cpuRenderWallMs:statistics(cpu),gpuSpanMs:statistics(spans),gpuSumMs:statistics(sums),passes:[...passes.values()].map(record=>({label:record.label,type:record.type,category:record.category,occurrences:record.values.length,executedFrames:record.frameCount,perExecutionMs:statistics(record.values),amortizedPerFrameMs:record.values.reduce((sum,value)=>sum+value,0)/frames})),categories:[...categories].map(([name,values])=>({name,perFrameMs:statistics(values),shareOfGpuSum:values.reduce((sum,value)=>sum+value,0)/sums.reduce((sum,value)=>sum+value,0)})),bsm:{executedFrames:bsmFrames,totalFrames:frames},startEpochMs:window.rows[first+10],endEpochMs:window.rows[last+10]+window.rows[last+1]};
}
/** @private Classify actual pass labels without claiming internal ray/air costs can be separated.
 * @param {string|null} label Original native descriptor label.
 * @returns {string} Frozen user-facing cost family.
 */
function _category(label){if(label==='Cloud hdr-before-temporal')return 'cloudColor';if(label==='Cloud BSM source/cascades')return 'BSM';if(label?.includes('atmosphere')||label?.includes('Atmospher')||label==='Cloud sky irradiance one row')return 'skyAtmosphere';if(label==='Forward opaque surface and motion'||label==='Globe surface and imagery')return 'ground';if(label==='Cesium HDR display transform and output encoding')return 'display';return 'other';}
