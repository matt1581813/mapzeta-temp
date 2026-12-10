import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {chromium} from 'playwright-core';
import {startServer,closeServer} from '../projectTools.mjs';
import {createScenarios,createBatches} from '../../tests/fixtures/cloudWgslFoundation/scenarios.mjs';

/** Run one budgeted native launch over already-built oracle/candidate bundles;reference and candidate devices never overlap.
 * @param {string} configPath Explicit thresholds,stage,Chrome path and six-launch/120s budget.
 * @returns {Promise<void>} Preserved raw outputs,generated reference WGSL,per-row worst errors and lifecycle/stability evidence.
 * @throws {Error} Busy/missing GPU telemetry,budget exhaustion,native failure or unchanged frozen numerical bound failure.
 */
export async function main(configPath){
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),config=JSON.parse(await readFile(configPath,'utf8')),artifact=path.join(root,'artifacts/migration/cloudWgslFoundation'),runId=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=path.join(artifact,'native',runId);await mkdir(directory,{recursive:true});
 const telemetry=execFileSync('nvidia-smi',['--query-gpu=utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true});await writeFile(path.join(directory,'gpuPreflight.txt'),telemetry);for(const row of telemetry.trim().split('\n'))if(Number(row.split(',')[0])>=60)throw new Error('GPU utilisation is at least60%;native launch not started.');
 const budgetPath=path.join(artifact,'nativeBudget.json');let budget;
 try{budget=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;budget={launches:[]};}
 if(budget.launches.length>=config.maximumNativeLaunches||config.maximumNativeLaunches>6||config.nativeDeadlineMs>120000)throw new Error('Native test budget exhausted or configuration exceeds task limit.');
 const identities=[];for(const file of [configPath,path.join(root,'tools/cloudWgslFoundation/runFoundation.mjs'),path.join(root,config.stage,'referenceWorker.js'),path.join(root,config.stage,'sceneWorker.js')]){const bytes=await readFile(file);identities.push({path:path.relative(root,file),sha256:createHash('sha256').update(bytes).digest('hex')});}
 const snapshot=await _snapshotSources(root,configPath,config,directory);
 budget.launches.push({runId,started:new Date().toISOString(),limitMs:config.nativeDeadlineMs});await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
 const report={status:'running',revision:config.revision,identities,snapshot,thresholds:config.thresholds,errors:[],scope:'Actual fixed TSL kernels vs actual product WGSL;not complete cloud lighting,BSM,LUT,Viewer or visual/performance acceptance.'};let host,browser,watchdog;
 try{
  host=await startServer('127.0.0.1',0,path.resolve(root,config.stage));browser=await chromium.launch({executablePath:config.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.nativeDeadlineMs);
  const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});await page.goto(host.url+'/tests/browser/cloudWgslFoundation/index.html');
  report.reference=await page.evaluate(_runWorker,'referenceWorker');await writeFile(path.join(directory,'referenceRaw.json'),JSON.stringify(report.reference,_finiteJson,2)+'\n');if(report.reference.error)throw new Error(report.reference.error);
  const shaderRows=[];for(let i=0;i<report.reference.result.shaders.length;i++){const code=report.reference.result.shaders[i],filename=`referenceShader${i}.wgsl`;await writeFile(path.join(directory,filename),code);shaderRows.push({path:filename,sha256:createHash('sha256').update(code).digest('hex')});}report.referenceShaders=shaderRows;
  report.candidate=await page.evaluate(_runWorker,'sceneWorker');await writeFile(path.join(directory,'candidateRaw.json'),JSON.stringify(report.candidate,_finiteJson,2)+'\n');if(report.candidate.error)throw new Error(report.candidate.error);
  report.comparison=await _compare(root,report.reference.result,report.candidate.result,config.thresholds);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
 finally{if(watchdog)clearTimeout(watchdog);await writeFile(path.join(directory,'results.json'),JSON.stringify(report,_finiteJson,2)+'\n');if(browser)await browser.close();if(host)await closeServer(host.server);console.log(path.join(directory,'results.json'));}
}

/** Browser-context lifecycle wrapper;always terminate only this test Worker after its result.
 * @private @param {string} name Already-built Worker basename. @returns {Promise<object>} Structured native result/error. @throws {Error} Actual Worker error.
 */
function _runWorker(name){return new Promise((resolve,reject)=>{const worker=new Worker('/dist/'+name+'.js',{type:'module'});let canvas;worker.onmessage=event=>{worker.terminate();canvas?.remove();resolve(event.data);};worker.onerror=event=>{worker.terminate();canvas?.remove();reject(new Error(event.message));};if(name==='sceneWorker'){canvas=document.createElement('canvas');canvas.width=canvas.height=8;document.body.append(canvas);const offscreen=canvas.transferControlToOffscreen();worker.postMessage({run:true,canvas:offscreen},[offscreen]);}else worker.postMessage({run:true});});}

/** Compare finite outputs against unchanged per-stage bounds;retain every row's max/worst sample and nonzero counts.
 * @private @param {string} root Project root. @param {object} reference Actual fixed TSL output. @param {object} candidate Actual candidate output. @param {object} limits Frozen stage bounds. @returns {Promise<object>} Detailed comparisons and independent analytic checks. @throws {Error} Any original bound or lifecycle failure.
 */
async function _compare(root,reference,candidate,limits){
 assert.deepEqual(reference.errors,[]);assert.deepEqual(candidate.errors,[]);assert.equal(reference.results.length,6);assert.equal(candidate.results.length,6);const input=createScenarios(),batches=createBatches(),rows=[];const stbn=await readFile(path.join(root,'artifacts/migration/cloudForkReference/assets/core/stbn.bin'));
 for(let batch=0;batch<batches.length;batch++){
  const expected=reference.results[batch].values,actual=candidate.results[batch].values;assert.equal(actual.length,expected.length);const statistics=Array.from({length:13},()=>({maxAbsolute:0,worst:null,finite:0,nonfinite:0})),nonzero={weather:0,extinction:0,optical:0,multipleStepOptical:0},originalNonzero={weather:0,extinction:0,optical:0,multipleStepOptical:0},appendedNonzero={weather:0,extinction:0,optical:0,multipleStepOptical:0};
  for(let i=0;i<input.count;i++){
   const query=input.values.slice(i*40,i*40+40),lod=query[23],frame=query[10];
   for(let row=0;row<13;row++)for(let lane=0;lane<4;lane++){
    const index=(i*13+row)*4+lane,e=expected[index],a=actual[index],stat=statistics[row];
    if(!Number.isFinite(e)||!Number.isFinite(a)){stat.nonfinite++;assert.equal(_classification(a),_classification(e),`nonfinite batch${batch}/case${i}/row${row}/${lane}`);continue;}
    stat.finite++;const error=Math.abs(a-e);let bound=limits.coefficientAbsolute;
    if(row===0)bound=limits.lod0Absolute;
    else if(row===1||row===11)bound=lod===0?limits.lod0Absolute:limits.mipOnlyQuantizationAbsolute;
    else if(row===2)bound=limits.heightFractionAbsolute;
    else if(row===3)bound=limits.densityAbsolute;
    else if(row===4)bound=limits.weightAbsolute;
    else if(row===6)bound=lane<2?limits.uvAbsolute:limits.distanceAbsoluteMeters+limits.distanceRelative*Math.abs(e);
    else if(row===7||row===8||row===12)bound=limits.distanceAbsoluteMeters+limits.distanceRelative*Math.abs(e);
    else if(row===9)bound=lane===0?limits.opticalDepthAbsolute+limits.opticalDepthRelative*Math.abs(e):limits.opticalRayDistanceAbsolute;
    else if(row===10)bound=limits.lod0Absolute;
    if(stat.worst===null||error>stat.maxAbsolute){stat.maxAbsolute=error;stat.worst={case:i,lane,reference:e,candidate:a,bound,query};}
    assert.ok(error<=bound,JSON.stringify({batch,case:i,row,lane,reference:e,candidate:a,error,bound,query}));
   }
   const byte=stbn[i%128+128*128*(frame%64)],observed=actual[(i*13)*4+2];assert.equal(Math.round(observed*255),byte,'exact STBN byte/slice');
   assert.ok(Math.abs(actual[(i*13+10)*4]-.01)<=limits.highLowRelativeMeters,'independent Earth-scale centimetre relative difference');
   const subset=i<160?originalNonzero:appendedNonzero;
   if(actual[(i*13+3)*4]>0||actual[(i*13+3)*4+1]>0||actual[(i*13+3)*4+2]>0){nonzero.weather++;subset.weather++;}
   if(actual[(i*13+5)*4+1]>0){nonzero.extinction++;subset.extinction++;}
   if(actual[(i*13+9)*4]>0&&actual[(i*13+9)*4+1]>0){nonzero.optical++;subset.optical++;}
   const iteration=Math.trunc(Math.max(0,query[11]+1+query[3]*(1-(query[11]+1))-query[7]));if(iteration===0){assert.equal(actual[(i*13+9)*4],.5);assert.equal(actual[(i*13+9)*4+1],0);}if(iteration>=2&&actual[(i*13+9)*4]>0&&actual[(i*13+9)*4+1]>0){nonzero.multipleStepOptical++;subset.multipleStepOptical++;}
  }
  if(batches[batch].coverage>0){assert.ok(nonzero.weather>0&&nonzero.extinction>0&&nonzero.multipleStepOptical>0,JSON.stringify({batch,nonzero}));}rows.push({batch,options:batches[batch],statistics,nonzero,originalNonzero,appendedNonzero});
 }
 const stable=candidate.stable;for(const field of ['textures','views','groups','writes'])assert.equal(stable.after[field]-stable.before[field],0,field);assert.equal(stable.serialAfter-stable.serialBefore,32);assert.equal(stable.after.submits-stable.before.submits,32);assert.equal(stable.after.canvasBorrows-stable.before.canvasBorrows,32);assert.equal(candidate.cancelled,true);assert.deepEqual(candidate.afterCancelled,candidate.beforeCancelled);assert.equal(candidate.partialRejected,true);assert.deepEqual(candidate.afterFailure,candidate.beforeFailure);assert.deepEqual(candidate.final,{textures:0,buffers:0,registry:0});
 assert.equal(candidate.rejectedFrame.submitRejected,true);assert.equal(candidate.rejectedFrame.serialAfter,candidate.rejectedFrame.serialBefore);assert.equal(candidate.rejectedFrame.frameActive,false);
 const first=candidate.results[0].values;assert.equal(first[7*4],-1);assert.equal(first[7*4+1],-1);assert.ok(Math.abs(first[7*4+2]+Math.sqrt(41))<1e-5);assert.ok(Math.abs(first[8*4+2]-Math.sqrt(41))<1e-5);assert.equal(first[(13+7)*4+1],-1,'original tangent discriminant mask');
 const material=candidate.layouts.find(item=>item.entries.length===7&&item.entries.filter(entry=>entry.texture!==undefined).length===5);assert.ok(material,'actual native 5-texture material layout');const bindingCounts={sampledTextures:material.entries.filter(entry=>entry.texture!==undefined).length,samplers:material.entries.filter(entry=>entry.sampler!==undefined).length,texture3D:material.entries.filter(entry=>entry.texture?.viewDimension==='3d').length,texture2D:material.entries.filter(entry=>entry.texture?.viewDimension==='2d').length};assert.deepEqual(bindingCounts,{sampledTextures:5,samplers:2,texture3D:3,texture2D:2});
 const analyticExpected=[174/255,87/255,114/255,114/255,0,0,1,1,1,0,0,1,128/255,128/255,128/255,1];for(let i=0;i<16;i++)assert.ok(Math.abs(candidate.analytic[i]-analyticExpected[i])<=(i<12?limits.lod0Absolute:limits.mipOnlyQuantizationAbsolute),JSON.stringify({analytic:i,actual:candidate.analytic[i],expected:analyticExpected[i]}));
 return {queriesPerBatch:input.count,batches:rows,analyticExpected,analyticActual:candidate.analytic,stable,bindingCounts,scope:'High/low check proves relative subtraction only;absolute ECEF→corrected atmosphere/Camera integration remains unimplemented.'};
}
/** @private @param {number} value Actual f32 output. @returns {string} Nonfinite identity. @throws No explicit errors. */
function _classification(value){return Number.isNaN(value)?'NaN':value===Infinity?'+Infinity':value===-Infinity?'-Infinity':'finite';}
/** @private @param {string} key JSON property name. @param {unknown} value Actual recorded value. @returns {unknown} Lossless nonfinite marker rather than JSON null. @throws No explicit errors. */
function _finiteJson(key,value){return typeof value==='number'&&!Number.isFinite(value)?_classification(value):value;}

/** Seal the actual built source closure,bundles and exact f32 inputs before consuming a native launch.
 * @private @param {string} root Project root. @param {string} configPath Executed configuration. @param {object} config Explicit stage/input identities. @param {string} directory This run's permanent directory.
 * @returns {Promise<{manifest:string,files:number,inputSha256:string}>} Snapshot identity;content-addressed source bytes remain outside mutable stage.
 * @throws {Error} If source changed since build or generated input bytes differ from the frozen batch.
 */
async function _snapshotSources(root,configPath,config,directory){
 const folder=path.join(directory,'inputSnapshots'),store=path.join(root,'artifacts/migration/cloudWgslFoundation/sourceStore');await mkdir(folder,{recursive:true});await mkdir(store,{recursive:true});
 const pending=new Map();for(const name of ['referenceBuild.json','candidateBuild.json']){const metadataPath=path.join(root,'artifacts/migration/cloudWgslFoundation',name),metadata=JSON.parse(await readFile(metadataPath,'utf8'));pending.set(metadataPath,undefined);for(const source of metadata.sources)pending.set(path.resolve(root,source.path),source.sha256);}
 for(const file of [configPath,path.join(root,'tools/cloudWgslFoundation/runFoundation.mjs'),path.join(root,'tests/fixtures/cloudWgslFoundation/scenarios.mjs'),path.join(root,'tests/fixtures/cloudWgslFoundation/inputManifest.json'),path.join(root,'tests/fixtures/cloudWgslFoundation/packedInputs.bin')])pending.set(file,pending.get(file));
 const records=[];for(const [file,expected]of pending){const bytes=await readFile(file),sha256=createHash('sha256').update(bytes).digest('hex');if(expected!==undefined)assert.equal(sha256,expected,'Source changed after build:'+file);await writeFile(path.join(store,sha256),bytes);records.push({path:path.relative(root,file),bytes:bytes.length,sha256,store:'artifacts/migration/cloudWgslFoundation/sourceStore/'+sha256});}
 for(const file of [path.join(root,config.stage,'referenceWorker.js'),path.join(root,config.stage,'sceneWorker.js'),configPath,path.join(root,'tools/cloudWgslFoundation/runFoundation.mjs'),path.join(root,'tests/fixtures/cloudWgslFoundation/scenarios.mjs'),path.join(root,'tests/fixtures/cloudWgslFoundation/packedInputs.bin')])await writeFile(path.join(folder,path.basename(file)),await readFile(file));
 const packed=await readFile(path.join(root,'tests/fixtures/cloudWgslFoundation/packedInputs.bin')),generated=Buffer.from(new Float32Array(createScenarios().values).buffer),inputSha256=createHash('sha256').update(packed).digest('hex');assert.deepEqual(generated,packed);assert.equal(inputSha256,config.packedInputSha256);
 const manifest=path.join(folder,'sourceManifest.json');await writeFile(manifest,JSON.stringify({sealedBeforeNative:true,files:records,inputSha256},null,2)+'\n');return {manifest:path.relative(root,manifest),files:records.length,inputSha256};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(path.resolve(process.argv[2]));
