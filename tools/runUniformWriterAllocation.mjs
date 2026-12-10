import {Session} from 'node:inspector/promises';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';

/** Isolate allocation of the actual prepared uniform writer without a network/GPU workload.
 * @param {string} configPath JSON with outputDirectory,participants,warmupFrames,frames,samplingInterval,optional fullBindings and workloadKind='temporalMatrix'.
 * @returns {Promise<void>} Retained statistical profile,exact input/output identity and checked final bytes.
 * @throws {Error} A reused output,actual compilation/profile error or incorrect production bytes;no retry/forcedGC.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),out=resolve(c.outputDirectory);await mkdir(out,{recursive:true});
 const matrix=c.workloadKind==='temporalMatrix',built=await build({entryPoints:[matrix?'tests/diagnostics/TemporalMatrixAllocation.ts':'tests/diagnostics/UniformWriterAllocation.ts'],outfile:resolve(out,'workload.mjs'),bundle:true,platform:'node',format:'esm',packages:'external',target:'node22',sourcemap:true,metafile:true,write:false});
 const identity=[];for(const file of Object.keys(built.metafile.inputs)){const bytes=await readFile(file);identity.push({path:file,sha256:createHash('sha256').update(bytes).digest('hex')});}
 for(const file of built.outputFiles)await writeFile(file.path,file.contents,{flag:'wx'});
 const module=await import(pathToFileURL(resolve(out,'workload.mjs')).href),workload=matrix?new module.TemporalMatrixAllocation(c.participants):new module.UniformWriterAllocation(c.participants);if(c.fullBindings)await workload.prepareDrawBindings();workload.run(c.warmupFrames);
 const session=new Session();session.connect();
 let sampled;
 try{await session.post('HeapProfiler.startSampling',{samplingInterval:c.samplingInterval,includeObjectsCollectedByMinorGC:true,includeObjectsCollectedByMajorGC:true});const started=performance.now();workload.run(c.frames);const elapsedMs=performance.now()-started;sampled=await session.post('HeapProfiler.stopSampling');
  await writeFile(resolve(out,'allocation-profile.json'),JSON.stringify(sampled.profile)+'\n',{flag:'wx'});
  let verified;try{verified=workload.verify();}catch(error){await writeFile(resolve(out,'results.json'),JSON.stringify({status:'failed',qualification:'Diagnostic fixture verification failed;raw profile retained,not an accepted allocation comparison.',identity,failure:error.stack},null,2)+'\n',{flag:'wx'});throw error;}
  const rows=[];_allocations(sampled.profile.head,[],rows);rows.sort(_largest);
  const estimatedBytes=rows.reduce(_sum,0),result={status:'completed',qualification:'Node CPU-only production-writer isolation;not Chromium/Scene FPS,exact allocation counts or CppGC attribution.',runtime:process.version,config:c,identity,verified,writes:c.frames*c.participants,elapsedMs,samples:sampled.profile.samples.length,estimatedBytes,estimatedBytesPerWrite:estimatedBytes/(c.frames*c.participants),top:rows.slice(0,15)};
  await writeFile(resolve(out,'results.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({output:out,writes:result.writes,estimatedBytes,estimatedBytesPerWrite:result.estimatedBytesPerWrite,top:result.top.slice(0,3)}));
 }finally{session.disconnect();}
}
/** @private Descend a finite native profile and attribute only self bytes once;no inclusive double counting. */
function _allocations(node,parents,rows){const stack=[...parents,node.callFrame];if(node.selfSize)rows.push({estimatedBytes:node.selfSize,stack});for(const child of node.children??[])_allocations(child,stack,rows);}
/** @private Order retained statistical self sizes. */
function _largest(a,b){return b.estimatedBytes-a.estimatedBytes;}
/** @private Sum actual reported self size estimates. */
function _sum(total,row){return total+row.estimatedBytes;}

try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
