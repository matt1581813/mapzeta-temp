import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

/** @private Hash exact retained bytes. @param {Uint8Array} bytes Actual file contents. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Remove only explicitly nonsemantic native identity/batch fields from a post-window comparison.
 * @param {{positions:number,indices:number,indexCount:number,mvp:number[],images:Array<{sourceId:number}>}[]} materials Actual captured material inputs.
 * @returns {object[]} Same geometry/matrix/ordered layer-alpha-mapping data,sorted by retained base geometry identity.
 */
function _logical(materials){return materials.map(material=>({positions:material.positions,indices:material.indices,indexCount:material.indexCount,mvp:material.mvp,images:material.images.map(({sourceId,...image})=>image)})).toSorted((a,b)=>a.positions-b.positions);}

/** Derive bounded diagnostic facts without restarting any browser or treating a failed restore as a passing performance gate.
 * @param {string} configPath Three retained native results,pixel difference and accepted source baseline.
 * @returns {Promise<void>} A reproducible summary with explicit unproven hypotheses and measured limits.
 * @throws {Error} Missing/failing raw-query validity,source drift or incorrect expected result identity.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),measurement=JSON.parse(await readFile(config.measurement,'utf8')),gray=JSON.parse(await readFile(config.gray,'utf8')),color=JSON.parse(await readFile(config.color,'utf8')),pixel=JSON.parse(await readFile(config.pixelDifference,'utf8'));
 assert.equal(measurement.status,'failed');assert.equal(measurement.phases.length,4);assert.equal(gray.status,'passed');assert.equal(color.status,'passed');
 const baseline=JSON.parse(await readFile(config.productBaseline,'utf8')),product=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));
 for(const file of product)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);
 const phases=[];
 for(const phase of measurement.phases){
  const capture=phase.capture;assert.equal(capture.gpu.frameCount,64);assert.equal(capture.gpu.droppedFrameCount,0);assert.equal(capture.gpu.droppedPassCount,0);
  for(let frame=0;frame<64;frame++){assert.equal(capture.rows[frame*7+3],1);assert.equal(capture.rows[frame*7+4],1);assert.equal(capture.rows[frame*7+5],0);}
  const coverageSum=phase.before.materials.reduce((sum,material)=>sum+material.images.reduce((total,image)=>total+image.coverageArea,0),0);
  phases.push({phase:phase.phase,visibleLayers:phase.visible,capturedFrames:64,...phase.summary,baseTiles:phase.before.geometry.length,batches:phase.before.materials.reduce((sum,material)=>sum+material.batchSizes.length,0),selectedUniqueNativeSources:new Set(phase.before.materials.flatMap(material=>material.images.map(image=>image.sourceId))).size,normalizedUvRectangleCoverageSum:coverageSum,normalizedUvMaskOutsideFraction:1-coverageSum/phase.before.associationCount,png:phase.png,actualPassCounts:[...new Set(capture.gpu.frames.map(frame=>frame.passCount))]});
 }
 const first=measurement.phases[0].before,last=measurement.phases.at(-1).before;
 const summary={status:'diagnostic_completed_with_unresolved_live_restore_not_performance_acceptance',recordedAt:new Date().toISOString(),productInputsVerified:product.length,productChanges:0,physicalDisplay:measurement.display,entryGpu:measurement.entryGpu,initializationMs:measurement.initializationMs,phases,restoration:{sameBaseGeometry:isDeepStrictEqual(first.geometry,last.geometry),sameLogicalLayerAlphaAndMapping:isDeepStrictEqual(_logical(first.materials),_logical(last.materials)),sameNativeIdentityAndBatches:isDeepStrictEqual(first.materials,last.materials),samePng:phases[0].png.sha256===phases.at(-1).png.sha256,pixelDifference:pixel,sourceBytesCaptured:false},nativeControls:[{result:config.gray,frames:gray.native.frames,submits:gray.native.submits,commands:gray.phases.map(phase=>phase.commands),pixels:gray.phases.map(phase=>phase.rgba),maximumColorDifference:gray.maximumColorDifference,resources:gray.native.resources,closed:gray.worker.closed},{result:config.color,frames:color.native.frames,submits:color.native.submits,commands:color.phases.map(phase=>phase.commands),pixels:color.phases.map(phase=>phase.rgba),maximumColorDifference:color.maximumColorDifference,resources:color.native.resources,closed:color.worker.closed}],evidenceLimits:['One live browser/four short windows;64frames are not independent runs.','Visible-layer changes also mediate native batching and source retirement;cannot assign all GPU cost to one shader instruction.','Normalized UV rectangle areas are not rasterized pixel weights or actual native texture instruction counters.','Timestamp quantization is visible;zero one-layer values are not zero GPU execution.','Full live test failed before normal Viewer destruction;do not claim its final GPU ledgers or ordinary Worker close gate passed.','Native gray/color constant controls omit live encoded bytes,decoded pixels,mips,partial coverage and filtering;they do not close the live restore issue.','Color control has2levels of layout-dependent difference within the predeclared original bound;simple gray quantization failure not reproduced.','No native DoUnregister/Present/ACK or GC causal claim;no product patch inferred.'],next:'Fingerprint real source bytes and all sampled native mip/layer contents for a minimal selected-tile restore,then isolate any actual content/layout fault before a product patch. Preserve every finite budget;do not repeat these windows.'};
 await writeFile(config.output,JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify({output:config.output,status:summary.status,productInputs:product.length,phases:phases.map(phase=>({visible:phase.visibleLayers,gpuMs:phase.gpuPassTotalMilliseconds.mean,draws:phase.draws,associations:phase.associations})),sameLogicalInputs:summary.restoration.sameLogicalLayerAlphaAndMapping,livePngEqual:summary.restoration.samePng,nativeControls:summary.nativeControls.map(control=>({maxColorDifference:control.maximumColorDifference,closed:control.closed}))}));
}
try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
