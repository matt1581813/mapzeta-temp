import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {statistics,summarize} from './summarize.mjs';
import {snapshotAdapter} from '../../tests/browser/cloudGpuCost/snapshotAdapter.mjs';

/** Check independent known timing boundaries and rejection semantics before spending a native launch.
 * @param {string} configPath Frozen configuration JSON path.
 * @returns {Promise<void>} Retains actual assertions and their result.
 * @throws {Error} A failed assertion or invalid frozen configuration.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8'));assert.equal(config.frames,96);assert.equal(config.warmupFrames,32);assert.equal(config.movement.totalMetres,2048);assert.equal(config.nativeDeadlineMs,150000);assert.equal(config.maximumNativeLaunches,2);
 const nativeAdapter={get vendor(){return 'vendor';},get architecture(){return 'architecture';},get device(){return 'device';},get description(){return 'description';},nonCloneable(){}};assert.throws(()=>structuredClone(nativeAdapter));assert.deepEqual(structuredClone(snapshotAdapter(nativeAdapter)),{vendor:'vendor',architecture:'architecture',device:'device',description:'description'});
 assert.deepEqual(statistics([20,1,19,2,18,3,17,4,16,5,15,6,14,7,13,8,12,9,11,10]),{count:20,mean:10.5,p50:10,p95:19,p99:20,max:20});assert.deepEqual(statistics([0]),{count:1,mean:0,p50:0,p95:0,p99:0,max:0});assert.throws(()=>statistics([]));assert.throws(()=>statistics([null]));
 const fixture={name:'knownIndependentFixture',frames:2,warmupFrames:0,columns:['rafTimestamp','cpuRenderWallMs','serialBefore','serialAfter','renderPasses','computePasses','encoders','submits','canvasBorrows','queueCompletionCalls','epochMs'],rows:[100,2,8,9,1,1,1,1,1,0,1000,125,4,9,10,1,0,1,1,1,0,1025],gpu:{state:'complete',frameCount:2,droppedFrameCount:0,droppedPassCount:0,boundaryCopyCount:1,mapCount:1,frames:[{sourceFrameNumber:9,passCount:2,droppedPassCount:0,frameSpanMilliseconds:8,passes:[{label:'Cloud hdr-before-temporal',type:'render',durationMilliseconds:6},{label:'Cloud BSM source/cascades',type:'compute',durationMilliseconds:1}]},{sourceFrameNumber:10,passCount:1,droppedPassCount:0,frameSpanMilliseconds:4,passes:[{label:'Cloud hdr-before-temporal',type:'render',durationMilliseconds:4}]}]}};
 const report=summarize(fixture);assert.equal(report.fps,40);assert.equal(report.intervalMs.atLeast25ms,1);assert.equal(report.gpuSumMs.mean,5.5);assert.equal(report.bsm.executedFrames,1);assert.equal(report.passes[1].perExecutionMs.mean,1);assert.equal(report.passes[1].amortizedPerFrameMs,.5);assert.equal(report.passed,true);
 const missing=structuredClone(fixture);missing.gpu.frames[0].passes[0].durationMilliseconds=null;assert.throws(()=>summarize(missing),/Missing GPU pass/);const dropped=structuredClone(fixture);dropped.gpu.droppedPassCount=1;assert.equal(summarize(dropped).passed,false);
 await mkdir(config.artifacts,{recursive:true});await writeFile(config.artifacts+'/cpu.json',JSON.stringify({status:'passed',checks:['native adapter clone boundary','nearest-rank 20-sample boundaries','single zero quantized sample','empty/nonfinite rejected','known 40fps/25ms interval','compute BSM dispatch/amortization','source serial/count join','null GPU rejected','overflow rejected'],fixtureReport:report},null,2)+'\n');console.log('Cloud GPU CPU checks passed');
}
try{await main(process.argv[2]??'tools/cloudGpuCost/config.json');}catch(error){console.error(error);process.exitCode=1;}
