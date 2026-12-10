import {summarize as summarizeOriginal,statistics} from '../cloudGpuCost/summarize.mjs';
export {statistics};

/** Validate new static-window evidence and reuse the accepted actual-pass statistics implementation.
 * @param {{name:string,variant:string,frames:number,warmupFrames:number,columns:string[],rows:number[],before:object,after:object,gpu:object}} window Detached real Worker evidence.
 * @returns {object} Original statistics plus variant identity and all warmup/static invariant failures.
 * @throws {Error} Missing or malformed timestamp evidence from the result boundary.
 */
export function summarize(window){const report=summarizeOriginal(window),width=window.columns.length;report.variant=window.variant;for(let index=0;index<window.warmupFrames;index++){const o=index*width,r=window.rows;if(r[o+3]!==r[o+2]+1||r[o+6]!==1||r[o+7]!==1||r[o+8]!==1||r[o+9]!==0)report.failures.push('Warmup original-frame contract '+index);}for(const frame of window.gpu.frames)if(frame.passes.filter(pass=>pass.label==='Cloud hdr-before-temporal'&&pass.type==='render').length!==1)report.failures.push('Missing/duplicate cloud color pass');if(JSON.stringify(window.before.pose)!==JSON.stringify(window.after.pose))report.failures.push('Static pose changed');report.passed=report.failures.length===0;return report;}

/** Compare each scene with the mean of its bracketing baselines; drift is the absolute baseline-mean difference.
 * @param {Array<{variant:string,windows:object[]}>} segments Ordered B,V1,V2,V3,B segment summaries.
 * @returns {object[]} Per-scene measured values, signed savings, drift and explicitly inferred remainder.
 * @throws {Error} Incomplete segment order at the reporting boundary.
 */
export function compare(segments){if(segments.map(segment=>segment.variant).join(',')!=='B,V1,V2,V3,B')throw new Error('Incomplete frozen segment order');const scenes=[];for(const name of ['belowStatic','aboveStatic']){const windows=segments.map(segment=>segment.windows.find(window=>window.name===name)),cloud=windows.map(window=>window.categories.find(category=>category.name==='cloudColor').perFrameMs),baseline=(cloud[0].mean+cloud[4].mean)/2,drift=Math.abs(cloud[4].mean-cloud[0].mean),rows=cloud.map((timing,index)=>({segment:index,variant:segments[index].variant,timing,savingsMs:baseline-timing.mean,savingsPercent:(baseline-timing.mean)/baseline*100,distinguishable:Math.abs(baseline-timing.mean)>=drift}));scenes.push({name,baselineReference:'arithmetic mean of B-first and B-last cloudColor means',baselineMeanMs:baseline,baselineMinMeanMs:Math.min(cloud[0].mean,cloud[4].mean),baselineMaxMeanMs:Math.max(cloud[0].mean,cloud[4].mean),driftMs:drift,driftPercent:drift/baseline*100,rows,estimates:{airMs:baseline-cloud[1].mean,secondaryMs:baseline-cloud[2].mean,mainApproxMs:cloud[3].mean,otherPerSampleLightingInferredMs:cloud[1].mean+cloud[2].mean-baseline-cloud[3].mean},warning:'Differences are conditional diagnostic estimates; remainder is inferred, not independently measured. Effects may interact and need not add.'});}return scenes;}
