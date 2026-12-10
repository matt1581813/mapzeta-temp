import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

/** Compute the same fixed-mask X-grid metric on genuine captured GPU floats.
 * @param {Float32Array} values Actual RGBA FP32 region, 160 by160.
 * @param {Float32Array} baselineDisplay Actual baseline post-Film RGB used for every variant's mask.
 * @returns {{nearMean:number,farMean:number,ratio:number,nearCount:number,farCount:number,strongestColumns:object[]}} Relative blue-channel curvature by grid proximity and column.
 * @private
 */
function _grid(values,baselineDisplay){
 let nearSum=0,farSum=0,nearCount=0,farCount=0;const columns=[];
 for(let x=2;x<158;x++){let total=0,count=0;const lattice=(780+x+.5)*127/2560,distance=Math.abs(lattice-Math.round(lattice))*2560/127;
  for(let y=2;y<158;y++){const i=(y*160+x)*4,luma=(baselineDisplay[i]+baselineDisplay[i+1]+baselineDisplay[i+2])*85;if(luma<1||luma>40)continue;
   const value=Math.abs(values[i+6]-2*values[i+2]+values[i-2])/Math.max(values[i+2],1e-12);total+=value;count++;
   if(distance<1.5){nearSum+=value;nearCount++;}else if(distance>3){farSum+=value;farCount++;}
  }if(count>0)columns.push({x:780+x,value:total/count,count});
 }
 const nearMean=nearSum/nearCount,farMean=farSum/farCount;return {nearMean,farMean,ratio:nearMean/farMean,nearCount,farCount,strongestColumns:columns.sort((a,b)=>b.value-a.value).slice(0,18)};
}

/** Read bounded binary captures without copying a production algorithm.
 * @param {string} path Actual saved little-endian FP32 filename.
 * @returns {Promise<Float32Array>} Owned160x160 RGBA floats.
 * @throws Assertion for missing/wrong-sized evidence or a non-finite GPU result.
 * @private
 */
async function _read(path){const bytes=await readFile(path);assert.equal(bytes.byteLength,409600);const data=new Float32Array(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength));assert.ok(data.every(Number.isFinite));return data;}

/** Analyze the one frozen run without launching more browser work.
 * @param {string} configPath Existing experiment config with outputDirectory.
 * @returns {Promise<void>} Saves measured grid/branch/restoration evidence beside raw captures.
 * @throws Missing/unfinished evidence, unexpected resolution, or invalid binary result.
 */
async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),budget=JSON.parse(await readFile(config.outputDirectory+'/budget.json','utf8')),dir=budget.outputDirectory,report=JSON.parse(await readFile(resolve(dir,'results.json'),'utf8'));assert.equal(report.status,'completed');assert.equal(report.display.physicalWidth,2560);
 const baseline=await _read(resolve(dir,'linear_displayFloat32.bin')),results=[];
 for(const state of report.states){const linear=await _read(resolve(dir,state.name+'_linearFloat32.bin')),display=await _read(resolve(dir,state.name+'_displayFloat32.bin'));
  const row={name:state.name,fps:state.fps,gpuMeanPercent:state.gpuSamples.reduce((sum,item)=>sum+item[0],0)/state.gpuSamples.length,gpuMaxPercent:Math.max(...state.gpuSamples.map(item=>item[0])),memoryMaxMiB:Math.max(...state.gpuSamples.map(item=>item[1])),linear:_grid(linear,baseline),display:_grid(display,baseline)};
  if(state.name==='branch'){const channels=[0,0,0],mins=[Infinity,Infinity,Infinity],maxs=[-Infinity,-Infinity,-Infinity];let count=0;for(let i=0;i<baseline.length;i+=4){const luma=(baseline[i]+baseline[i+1]+baseline[i+2])*85;if(luma<1||luma>40)continue;count++;for(let c=0;c<3;c++){channels[c]+=linear[i+c]>.99?1:0;mins[c]=Math.min(mins[c],linear[i+c]);maxs[c]=Math.max(maxs[c],linear[i+c]);}}row.branch={maskPixels:count,overPoint99:channels,mins,maxs,semantics:['valid coverage','ground intersection','physical endpoint directly returned']};}
  results.push(row);
 }
 const original=results.find(row=>row.name==='linear'),candidate=results.find(row=>row.name==='cubic'),restored=results.find(row=>row.name==='linearRestore');
 const summary={source:dir,roi:report.floatRegion,mask:'same baseline display RGB mean codes in [1,40]',results,nearReduction:1-candidate.linear.nearMean/original.linear.nearMean,restoreRelative:restored.linear.nearMean/original.linear.nearMean,limits:'Single Scene diagnostic, not a full quality/performance acceptance. Branch output is a diagnostic marker, not imagery.'};
 await writeFile(resolve(dir,'gridAnalysis.json'),JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary,null,2));
}
await main(process.argv[2]??'tools/atmosphereColumnReconstructionConfig.json');
