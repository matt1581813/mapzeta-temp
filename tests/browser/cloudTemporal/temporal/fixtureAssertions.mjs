/** Inspect registered parents/pages and test-created native objects before Backend destruction.
 * @param {object} backend Actual Backend. @param {object} counts Native creation/destruction counters.
 * @returns {object} Comparable resource-owner ledger, excluding the unregistered canvas presentation lease.
 */
export function fixtureLedger(backend,counts){return {textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount,registeredTextures:backend.resources.textureCount,uniformPages:backend.uniformPageSetCount,uniformBuffers:backend.uniformBufferCount,nativeTextures:counts.liveTextures,nativeBuffers:counts.liveBuffers};}

/** Retire each independent owner even after a failure; the original failure remains authoritative.
 * @param {object} backend Actual Backend to destroy last. @param {object} counts Native live counters.
 * @param {object} baseline Ledger captured before any component/medium allocation.
 * @param {Array<{label:string,release:Function}>} steps Ordered component releases, each attempted once.
 * @param {Error|undefined} originalError Existing execution failure, if any.
 * @returns {{ledger:object,error:Error|undefined}} Before/after ledgers and all cleanup failures, preserving the first execution error.
 */
export function cleanupFixture(backend,counts,baseline,steps,originalError){
 const failures=[];
 for(const step of steps){try{step.release();}catch(error){failures.push({label:step.label,message:error.stack??String(error)});}}
 const beforeBackendDestroy=fixtureLedger(backend,counts);
 for(const [key,expected] of Object.entries(baseline))if(beforeBackendDestroy[key]!==expected)failures.push({label:'component-ledger',message:key+': '+beforeBackendDestroy[key]+' != Backend baseline '+expected});
 try{backend.destroy();}catch(error){failures.push({label:'Backend.destroy',message:error.stack??String(error)});}
 const afterBackendDestroy=fixtureLedger(backend,counts);
 for(const [key,value] of Object.entries(afterBackendDestroy))if(value!==0)failures.push({label:'final-ledger',message:key+': '+value+' != 0'});
 return {ledger:{baseline,beforeBackendDestroy,afterBackendDestroy,failures},error:originalError??(failures.length?new Error('Fixture cleanup failed: '+failures.map(row=>row.label+': '+row.message).join('\n')):undefined)};
}

/** Check actual GPU fresh pixels, including front=-1 from fully occluded cloud intervals.
 * @param {number[]} values GeometryProbe readback, four vec4s per full pixel.
 * @param {number} width Full physical width. @param {number} height Full physical height.
 * @returns {object} Actual target/fresh counts and central geometric shell distance.
 * @throws {Error} Original predicate, guide alignment or ULP control mismatch.
 */
export function assertGeometryCapture(values,width,height){
 let fresh=0,complete=0,truncated=0;
 for(let i=0;i<width*height;i++){
  const q=i*16;if(values[q+11]!==1)throw new Error('Original paired predicate mismatch');if(values[q+1])truncated++;else complete++;
  if(values[q+14]){fresh++;if((values[q+2]>=0)!==Boolean(values[q+1]))throw new Error('March guide/full-target predicate mismatch at fresh pixel '+i);}
  if(values[q+6]>0&&(values[q+8]!==1||values[q+10]!==0))throw new Error('Paired end +/- ULP boundary failed');
 }
 const center=(Math.floor(height/2)*width+Math.floor(width/2))*16,end=values[center+6]+values[center+7],distance=end/values[center+12]*-values[center+13];
 return {values,fresh,complete,truncated,centralShellEyeDistance:distance};
}

/** Require the real rasterized thin occluder to cover nonfresh full pixels.
 * @param {object} result Actual coverage and GPU geometry/fresh readbacks.
 * @returns {{covered:number,coveredNonfresh:number}} Nonempty geometric/Bayer controls.
 * @throws {Error} Empty coverage or no covered pixel outside this phase's actual march samples.
 */
export function assertThinCoverage(result){let covered=0,coveredNonfresh=0;for(let i=0;i<result.width*result.height;i++)if(result.coverage[i*4+3]>0){covered++;if(result.geometry.values[i*16+14]===0)coveredNonfresh++;}if(covered===0||coveredNonfresh===0)throw new Error('Thin occluder needs nonzero coverage and covered nonfresh pixels: '+result.name);return {covered,coveredNonfresh};}

/** Verify both low and full signal bytes when opaque geometry blocks the cloud entrance.
 * @param {object} result Actual low, resolved and independent frozen full readbacks.
 * @returns {void} No value. @throws {Error} Nontransparent color, nonempty front or lost truncation provenance.
 */
export function assertFullyOccluded(result){
 for(const key of ['lowColor','resolvedColor','fullColor'])if(result[key].some(value=>value!==0))throw new Error('Fully occluded '+key+' must be transparent zero');
 for(const key of ['lowFront','resolvedFront','fullFront'])if(result[key].some(value=>value!==-1))throw new Error('Fully occluded '+key+' must be -1');
 if(result.lowTruncatedLimit.some(value=>value<0)||result.resolvedComplete.some(value=>value!==0))throw new Error('Fully occluded cloud lost truncated provenance');
}

/** Assert known seeded controls against the full production fragment output, not helper output.
 * @param {object} result Case name, target/fresh RGBA/front and expected history/current selection.
 * @returns {object} Exact expected values and bounded maximum numeric error.
 * @throws {Error} History is ignored, wrongly reused, or fresh does not bypass it.
 */
export function assertFragmentControl(result){
 const expected=result.acceptHistory?[1.5,1.5,1.5,.5]:[1,1,1,.5];let maximum=0;
 for(let c=0;c<4;c++){const error=Math.abs(result.target[c]-expected[c]);if(!Number.isFinite(result.target[c])||error>1e-5+1e-4*Math.abs(expected[c]))throw new Error('Production fragment selection failed: '+result.name+' channel '+c);maximum=Math.max(maximum,error);if(result.fresh[c]!==[1,1,1,.5][c])throw new Error('Production fresh bypass failed: '+result.name);}
 if(result.targetFront!==1000||result.freshFront!==1000||result.targetComplete!==1||result.freshComplete!==1)throw new Error('Production fragment control changed front/completeness: '+result.name);
 if(!(result.targetCoverage>0&&result.freshCoverage>0&&result.targetDepth>0&&result.targetDepth<=1&&result.freshDepth>0&&result.freshDepth<=1))throw new Error('Production fragment control requires actual covered finite depth: '+result.name);
 return {expected,current:[1,1,1,.5],seededHistory:[1.5,1.5,1.5,.5],maximum};
}
