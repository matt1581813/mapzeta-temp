import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';

/** Freeze the component retest's active closure while preserving CPU/ordinary evidence at its actual compiled versions.
 * @param {string} configPath Owned task JSON.
 * @returns {Promise<void>} Writes active sources and separately labelled archived evidence;never launches a browser.
 * @throws {Error} Incomplete gates,component input drift,archive mismatch or filesystem failure.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),base=config.artifacts,build=JSON.parse(await readFile(base+'/build.json','utf8')),checks=JSON.parse(await readFile(base+'/staticChecks.json','utf8')),cpuDirectories=(await readdir(base+'/cpu')).sort(),cpu=base+'/cpu/'+cpuDirectories.at(-1),cpuResult=JSON.parse(await readFile(cpu+'/results.json','utf8')),cpuCapture=JSON.parse(await readFile(cpuResult.inputManifest,'utf8'));
 if(checks.status!=='passed'||cpuResult.status!=='passed')throw new Error('CPU/strict/static gates are incomplete');
 const activePaths=new Set([configPath,base+'/build.json',base+'/staticChecks.json','package-lock.json','tools/projectTools.mjs','tools/cloudPass/compare.mjs','tests/fixtures/cloudPass/scenarios.mjs',config.taskDirectory+'/task.md',config.taskDirectory+'/executionFreeze.md']),activeExpected=new Map(),evidenceSources=[],buildCurrentDrift=[],store=base+'/executionSourceStore';
 await mkdir(store,{recursive:true});
 for(const entry of build.compiledInputs){
  const archived=await readFile(entry.archive);if(_sha(archived)!==entry.sha256)throw new Error('Actual compiler archive mismatch: '+entry.archive);
  evidenceSources.push(await _archive(entry.path,archived,store,entry.graph+' compiler input'));activePaths.add(entry.archive);
  const current=_sha(await readFile(entry.path));if(current!==entry.sha256){if(entry.graph==='component')throw new Error('Component compiler input drift: '+entry.path);buildCurrentDrift.push({graph:entry.graph,path:entry.path,compiled:entry.sha256,current});}
  if(entry.graph==='component'){activePaths.add(entry.path);activeExpected.set(entry.path,entry.sha256);}
 }
 for(const file of Object.keys(build.component.outputs))activePaths.add(file);
 for(const source of build.sources){
  const current=await readFile(source.path),actual=_sha(current);let bytes=current;
  if(actual!==source.sha256){
   if(activePaths.has(source.path))throw new Error('Active component build input drift: '+source.path);
   // Only ordinary source paths may drift here. Their exact compiler bytes already live in this task's store.
   bytes=await readFile(base+'/compiledSourceStore/'+source.sha256);if(_sha(bytes)!==source.sha256)throw new Error('Archived ordinary build identity mismatch: '+source.path);
   if(!buildCurrentDrift.some(row=>row.path===source.path))buildCurrentDrift.push({graph:'ordinary evidence',path:source.path,compiled:source.sha256,current:actual});
  }
  evidenceSources.push(await _archive(source.path,bytes,store,'build input/output'));
  if(source.path.startsWith(config.stage+'/assets/')||source.path===base+'/baseline/manifest.json')activePaths.add(source.path);
 }
 for(const entry of build.frozen)activePaths.add(entry.archive);
 for(const folder of ['tools/cloudTemporal','tests/browser/cloudTemporal','tests/render/volume/cloudTemporal','tests/fixtures/cloudTemporal'])for(const entry of await readdir(folder,{withFileTypes:true}))if(entry.isFile())activePaths.add(folder+'/'+entry.name);
 for(const file of [cpu+'/results.json',cpu+'/results.log',cpu+'/metafile.json',cpuResult.inputManifest])evidenceSources.push(await _archive(file,await readFile(file),store,'executed CPU metadata'));
 for(const entry of [...cpuCapture.inputs,...cpuCapture.outputs]){const bytes=await readFile(entry.archive);if(_sha(bytes)!==entry.sha256)throw new Error('Executed CPU archive mismatch: '+entry.archive);evidenceSources.push(await _archive(entry.path,bytes,store,'executed CPU input/output'));activePaths.add(entry.archive);}
 const sources=[];for(const file of activePaths){const bytes=await readFile(file),expected=activeExpected.get(file);if(expected!==undefined&&_sha(bytes)!==expected)throw new Error('Component source changed while freezing: '+file);sources.push(await _archive(file,bytes,store,'active component retest'));}
 const protectedChanges=[],baseline=JSON.parse(await readFile(base+'/baseline/manifest.json','utf8')),owned=new Set(['src/render/features/volume/clouds/CloudViewPass.ts','src/render/features/volume/clouds/CloudScenePass.ts','src/render/features/volume/clouds/shaders/cloudView.wgsl']);for(const source of baseline.rows.filter(source=>source.path.startsWith('src/')||source.path.startsWith('dist/')||source.path.startsWith('packages/')||source.path.startsWith('widgets/'))){const actual=_sha(await readFile(source.path));if(actual!==source.sha256)protectedChanges.push({path:source.path,owned:owned.has(source.path),before:source.sha256,after:actual});}
 const budget=JSON.parse(await readFile(base+'/nativeBudget.json','utf8')),closure={createdAt:new Date().toISOString(),taskRevision:config.revision,scope:'Component retest active closure;ordinary and CPU evidence remain bound to their archived execution versions.',candidateNativeExecuted:false,nativeLaunchesUsed:budget.launches.length,sourceStore:'executionSourceStore',sources,evidenceSources,buildCurrentDrift,cpuDirectory:cpu,strictProjects:checks.checks.slice(0,4),frozenReference:build.frozen,productChanges:protectedChanges.filter(change=>change.owned),parallelChanges:protectedChanges.filter(change=>!change.owned),note:'Native rechecks active sources only. Ordinary-only current drift is recorded without substituting later source for compiled evidence or endlessly rebuilding. First failed native records remain intact.'};await writeFile(base+'/executionClosure.json',JSON.stringify(closure,null,2)+'\n');
 let bytes=0;for(const folder of [config.stage,base,config.taskDirectory,'tools/cloudTemporal','tests/browser/cloudTemporal','tests/render/volume/cloudTemporal','tests/fixtures/cloudTemporal'])bytes+=await _bytes(folder);if(bytes>config.maximumRetainedBytes)throw new Error('Owned files exceed512MiB');console.log(JSON.stringify({closure:base+'/executionClosure.json',sha256:_sha(await readFile(base+'/executionClosure.json')),activeFiles:sources.length,evidenceRecords:evidenceSources.length,cpuDirectory:cpu,ownedBytes:bytes,buildCurrentDrift,productChanges:closure.productChanges,parallelChanges:closure.parallelChanges,candidateNativeExecuted:false,nativeLaunchesUsed:budget.launches.length}));
}
/** Preserve exact bytes at a shared content-addressed evidence boundary.
 * @param {string} file Logical source/output path at the recorded execution version.
 * @param {Uint8Array} bytes Exact current or already archived bytes,never silently substituted.
 * @param {string} store Owned immutable byte store.
 * @param {string} role Active component or historical execution-evidence scope.
 * @returns {Promise<{path:string,bytes:number,sha256:string,archive:string,role:string}>} Verified archived identity.
 * @throws {Error} Filesystem or content-address mismatch.
 */
async function _archive(file,bytes,store,role){const sha256=_sha(bytes),archive=store+'/'+sha256;try{await writeFile(archive,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}if(_sha(await readFile(archive))!==sha256)throw new Error('Execution sourceStore mismatch: '+file);return {path:file,bytes:bytes.length,sha256,archive,role};}
/** @private Hash exact current/archived bytes. @param {Uint8Array} bytes Source bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Count owned directories only. @param {string} folder Owned root. @returns {Promise<number>} Byte total. @throws {Error} Filesystem failure. */
async function _bytes(folder){let bytes=0;for(const entry of await readdir(folder,{withFileTypes:true})){const file=folder+'/'+entry.name;bytes+=entry.isDirectory()?await _bytes(file):(await readFile(file)).length;}return bytes;}
try{await main(process.argv[2]??'tools/cloudTemporal/config.json');}catch(error){console.error(error);process.exitCode=1;}
