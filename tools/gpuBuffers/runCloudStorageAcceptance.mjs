import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,copyFile,readdir,stat} from 'node:fs/promises';
import {resolve,dirname,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,startServer,closeServer} from '../projectTools.mjs';
const executeFile=promisify(execFile);
/** @private Hash real source bytes for reproducible old/new comparison. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Write bounded evidence, preserving the separately named old baseline. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Count only this task's retained evidence; never scan the whole workspace. */
async function _size(path){let size=0;for(const item of await readdir(path,{withFileTypes:true})){const child=resolve(path,item.name);size+=item.isDirectory()?await _size(child):(await stat(child)).size;}return size;}
/** @private Keep each explicitly documented execution revision terminal; never reset the first failed budget. */
function _recordName(config,name){return config.executionRevision===undefined?name+'.json':name+'-r'+config.executionRevision+'.json';}
/** @private Query the physical monitor and actual NVIDIA host identity with the existing bounded read-only probe. */
async function _host(id){const result=await executeFile('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','tools/gpuBuffers/poolNativePreflight.ps1','-TaskPid',String(process.pid),'-RunId',id],{cwd:projectRoot,windowsHide:true,timeout:30000,maxBuffer:131072});return JSON.parse(result.stdout.replace(/^\uFEFF/,''));}
/** @private Compile real current consumers and archive the closure without launching a browser. */
async function _prepare(config,configPath){
 const state=resolve(projectRoot,config.taskDirectory,_recordName(config,'nativeState'));await assert.rejects(readFile(state),{code:'ENOENT'});
 // Load the exact frozen old kernel body but resolve its unchanged dependencies beside the original source.
 // Both old and new consumers must use the Backend's same ShaderSource admission WeakSet.
 const oldSource=resolve(projectRoot,config.taskDirectory,'baseline/src/render/features/volume/clouds/CloudKernel.ts');
 const result=await build({absWorkingDir:projectRoot,entryPoints:{worker:'tests/browser/cloudStorage/worker.mjs',foundation:'tests/browser/cloudWgslFoundation/sceneWorker.mjs',sceneInputs:'tests/browser/cloudSceneInputs/sceneWorker.mjs'},outdir:config.buildDirectory,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,plugins:[{name:'frozen-cloud-consumer',setup(builder){builder.onLoad({filter:/cloud-storage-integration[\\/]baseline[\\/].*CloudKernel\.ts$/},async args=>{assert.equal(resolve(args.path),oldSource);return {contents:await readFile(oldSource,'utf8'),loader:'ts',resolveDir:resolve(projectRoot,'src/render/features/volume/clouds')};});}}]});
 const baseline=JSON.parse(await readFile(resolve(projectRoot,config.taskDirectory,'baseline.json'),'utf8'));
 const oldBytes=await readFile(resolve(projectRoot,config.taskDirectory,'baselineKernel.js'));assert.equal(_sha(oldBytes),baseline.bundleSha256);
 const oldOutput='.tmp/.build/browserTests/cloudStorageBaseline/kernel.js';await mkdir(dirname(resolve(projectRoot,oldOutput)),{recursive:true});await writeFile(resolve(projectRoot,oldOutput),oldBytes);
 const inputs=new Set([...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs),oldOutput,configPath,'tools/gpuBuffers/runCloudStorageAcceptance.mjs','tools/gpuBuffers/poolNativePreflight.ps1','tests/browser/cloudStorage/index.html','tools/projectTools.mjs','package.json','package-lock.json']);
 const files=[];for(const path of [...inputs].sort()){const bytes=await readFile(resolve(projectRoot,path));files.push({path,sha256:_sha(bytes),bytes:bytes.length});}
 const identity=_sha(JSON.stringify(files)),runId=new Date().toISOString().replaceAll(':','-'),directory=resolve(projectRoot,config.artifactDirectory,runId+'-prepare');
 const size=files.reduce((sum,file)=>sum+file.bytes,0);assert.ok(size<config.maximumEvidenceBytes-1048576,'Source closure too large');
 await mkdir(directory,{recursive:true});for(const file of files){const target=resolve(directory,'closure',file.path);await mkdir(dirname(target),{recursive:true});await copyFile(resolve(projectRoot,file.path),target);}
 const manifest={identity,files,baseline:baseline.bundleSha256,browserSha256:_sha(await readFile(config.browserExecutable)),directory,metafile:result.metafile};
 assert.equal(_sha(await readFile(oldSource)),baseline.files.find(file=>file.path.endsWith('/CloudKernel.ts')).sha256);
 assert.equal(Object.keys(result.metafile.inputs).filter(path=>path.endsWith('/shaders/ShaderSource.ts')).length,1,'Old/new must share one ShaderSource module');
 await _json(resolve(directory,'manifest.json'),manifest);await _json(resolve(projectRoot,config.taskDirectory,_recordName(config,'prepared')),{identity,manifest:relative(projectRoot,resolve(directory,'manifest.json'))});
 console.log(JSON.stringify({prepared:true,files:files.length,identity,browserLaunches:0}));
}
/** @private Require all compiled/source/browser bytes to match before or after native execution. */
async function _verify(manifest,config){assert.equal(_sha(JSON.stringify(manifest.files)),manifest.identity);for(const file of manifest.files)assert.equal(_sha(await readFile(resolve(projectRoot,file.path))),file.sha256,file.path);assert.equal(_sha(await readFile(config.browserExecutable)),manifest.browserSha256);}
/** @private One original Worker/Backend/compositor functional run; terminal state prevents any automatic rerun. */
async function _run(config){
 const task=resolve(projectRoot,config.taskDirectory),state=resolve(task,_recordName(config,'nativeState'));await assert.rejects(readFile(state),{code:'ENOENT'});
 const prepared=JSON.parse(await readFile(resolve(task,_recordName(config,'prepared')),'utf8')),manifest=JSON.parse(await readFile(resolve(projectRoot,prepared.manifest),'utf8'));assert.equal(prepared.identity,manifest.identity);await _verify(manifest,config);
 const id='cloudStorage-'+new Date().toISOString().replaceAll(':','-'),before=await _host(id);
 if(before.status!=='ready'){await _json(resolve(task,'waiting.json'),before);console.log('Waiting: '+before.status+'; no browser launched.');return;}
 const directory=resolve(projectRoot,config.artifactDirectory,id);await mkdir(directory,{recursive:true});await _json(resolve(directory,'hostBefore.json'),before);
 const record={status:'running',nodePid:process.pid,browserLaunches:1,identity:manifest.identity,manifest:prepared.manifest,started:new Date().toISOString(),errors:[]};
 await writeFile(state,JSON.stringify(record),{flag:'wx'});
 let host,context,timer,failure,expired=false,closing=false;
 try{
  console.log('Starting one bounded cloud storage native run.');
  timer=setTimeout(()=>{expired=true;if(context)void context.close().catch(error=>record.errors.push(String(error)));},config.deadlineMs);
  host=await startServer('127.0.0.1',0);
  context=await chromium.launchPersistentContext(resolve(projectRoot,'.tmp/.build/cloudStorage/profiles',id),{executablePath:config.browserExecutable,headless:true,viewport:{width:before.monitor.width,height:before.monitor.height},deviceScaleFactor:1,args:['--pool-native-run='+id],timeout:30000});
  context.on('close',()=>{if(!closing&&!expired)record.errors.push('Unexpected browser close');});
  const page=context.pages()[0];page.on('pageerror',error=>record.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')record.errors.push(message.text());else console.log(message.text().slice(0,256));});
  await page.goto(host.url+'/tests/browser/cloudStorage/index.html');
  record.actual=await page.evaluate(options=>window.runCloudStorage(options),{width:before.monitor.width,height:before.monitor.height});
  assert.equal(record.actual.status,'passed',record.actual.failure);assert.deepEqual(record.actual.errors,[]);assert.deepEqual(record.errors,[]);
  assert.deepEqual(record.actual.cases.map(row=>row.name),['dedicated','pooled','stable','cancellation','replacement','retirement','device-loss']);
  assert.deepEqual(record.actual.extent,[before.monitor.width,before.monitor.height]);assert.equal(record.actual.adapter.vendor,'nvidia');
  assert.ok(record.actual.counts.submits<=32);assert.equal(record.actual.counts.waits,0);assert.equal(record.actual.final.manager.budgetChargedBytes,0);
  await _verify(manifest,config);record.status='passed';
 }catch(error){failure=error;record.status=expired?'timeout':'failed';record.failure=String(error.stack??error);}
 finally{
  clearTimeout(timer);closing=true;
  try{await context?.close();}catch(error){record.errors.push(String(error));failure??=error;}
  try{if(host)await closeServer(host.server);}catch(error){record.errors.push(String(error));failure??=error;}
  try{await _json(resolve(directory,'hostAfter.json'),await _host(id));}catch(error){record.errors.push(String(error));failure??=error;}
  if(record.errors.length){record.status=expired?'timeout':'failed';failure??=new Error('Host cleanup/errors');}
  record.finished=new Date().toISOString();
  if(await _size(resolve(projectRoot,config.artifactDirectory))>config.maximumEvidenceBytes-65536){record.status='failed';record.failure='Evidence size exceeded';failure??=new Error(record.failure);}
  await _json(resolve(directory,'results.json'),record);await _json(state,record);console.log(record.status+': '+directory);
 }
 if(failure)throw failure;
}
/** Prepare or run this explicit finite configuration; omitted modes cannot start native work.
 * @param configPath Checked-in JSON configuration. @param mode Explicit prepare/run.
 * @returns Completion of the selected stage. @throws Configuration, source identity or actual validation failure.
 */
export async function main(configPath,mode){
 assert.ok(mode==='prepare'||mode==='run');const config=JSON.parse(await readFile(resolve(projectRoot,configPath),'utf8'));
 assert.equal(config.taskDirectory,'.ai/.doc/2026-11-15-cloud-storage-integration');assert.equal(config.artifactDirectory,'artifacts/migration/cloudStorage');assert.equal(config.buildDirectory,'.tmp/.build/browserTests/cloudStorage');assert.ok(config.executionRevision===undefined||config.executionRevision===2||config.executionRevision===3);assert.equal(config.browserLaunches,1);assert.ok(config.deadlineMs>0&&config.deadlineMs<=300000);assert.ok(config.maximumEvidenceBytes<=16777216);
 if(mode==='prepare')await _prepare(config,configPath);else await _run(config);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{await main(process.argv[2],process.argv[3]);}catch(error){console.error(error);process.exitCode=1;}}
