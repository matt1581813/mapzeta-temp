import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {readFile,writeFile,readdir,mkdir,open} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

/** @private Hash exact retained evidence bytes. @param {Uint8Array} bytes File contents. @returns {string} SHA-256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Read one declared JSON record. @param {string} path Workspace-relative path. @returns {Promise<object>} Parsed record. @throws {Error} File or JSON error. */
async function _json(path){return JSON.parse(await readFile(path,'utf8'));}
/** @private Persist a recoverable host progress boundary. @param {string} path Evidence path. @param {object} record Actual state. @returns {Promise<void>} Saved JSON. @throws {Error} Write failure. */
async function _save(path,record){await writeFile(path,JSON.stringify(record,null,2)+'\n');}
/** @private Enumerate existing run directories at a declared result root. @param {string} root Gate output root. @returns {Promise<Set<string>>} Existing child directories. @throws {Error} Unexpected filesystem failure. */
async function _directories(root){try{return new Set((await readdir(root,{withFileTypes:true})).filter(item=>item.isDirectory()).map(item=>item.name));}catch(error){if(error.code!=='ENOENT')throw error;return new Set();}}
/** @private Read whole-card load only before starting native work. @returns {Promise<string>} Actual nvidia-smi CSV;all cards must be below the frozen threshold. @throws {Error} Monitoring failure. */
function _gpu(){return new Promise((complete,reject)=>{execFile('nvidia-smi',['--query-gpu=utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{windowsHide:true},(error,stdout)=>{if(error)reject(error);else complete(stdout.trim());});});}
/** @private Stop only this controller's timed-out owned process tree. @param {number} pid Spawned gate PID. @returns {Promise<void>} Native process-tree termination completed. @throws {Error} Process cleanup failure. */
function _stopTree(pid){return new Promise((complete,reject)=>{execFile('taskkill',['/PID',String(pid),'/T','/F'],{windowsHide:true},error=>{if(error)reject(error);else complete();});});}
/** @private Run an original functional gate once,retaining its native result and complete host log.
 * @param {{name:string,script:string,configuration:string,resultRoot:string,resultFile:string}} gate Frozen original command/output contract.
 * @param {string} logPath Exclusive log destination. @param {number} timeoutMs Finite host watchdog,never a Scene frame driver.
 * @returns {Promise<{code:number|null,signal:string|null,pid:number,watchdogExpired:boolean,cleanupError?:string}>} Actual process exit.
 * @throws {Error} Process launch or evidence failure.
 */
async function _run(gate,logPath,timeoutMs){
 const log=await open(logPath,'wx'),child=spawn(process.execPath,[gate.script,gate.configuration],{cwd:process.cwd(),stdio:['ignore',log.fd,log.fd],windowsHide:true});let timer,watchdogExpired=false,cleanupError;
 try{const exit=await new Promise((complete,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>complete({code,signal}));timer=setTimeout(/** Bound only this owned host test process;never poll or modify the measured Worker. */()=>{watchdogExpired=true;void _stopTree(child.pid).catch(error=>{cleanupError=String(error);child.kill();});},timeoutMs);});return {...exit,pid:child.pid,watchdogExpired,cleanupError};}
 finally{clearTimeout(timer);await log.close();}
}
/** @private Verify native input/output identities and archive compiled test files before a later gate overwrites staging.
 * @param {string} output Actual new result directory. @param {string} archive Per-gate retained source-store directory.
 * @param {string} buildSha Frozen staged three-entry metadata SHA. @param {Map<string,string>} frozen Frozen source/config/test/tool hashes.
 * @returns {Promise<{identities:number,files:number}>} All recorded identities verified and their bytes retained.
 * @throws {Error} Changed served build,input,output or native metadata.
 */
async function _archive(output,archive,buildSha,frozen){
 await mkdir(archive+'/sourceStore',{recursive:true});const rows=[];let ordinary=false,specific=false;
 // Standalone GPU fixtures record testBuildMetadata only;ordinary Viewer fixtures also record the served three-entry build. Preserve each actual format.
 try{const bytes=await readFile(output+'/buildMetadata.json');assert.equal(_sha(bytes),buildSha,'Gate must use the frozen staged build');const metadata=JSON.parse(bytes);rows.push(...metadata.sources,...metadata.outputs);await writeFile(archive+'/buildMetadata.json',bytes);ordinary=true;}catch(error){if(error.code!=='ENOENT')throw error;}
 try{const bytes=await readFile(output+'/testBuildMetadata.json');await writeFile(archive+'/testBuildMetadata.json',bytes);rows.push(...JSON.parse(bytes).sources);specific=true;}catch(error){if(error.code!=='ENOENT')throw error;}
 assert.ok(ordinary||specific,'The actual native gate must record its input/output identity');const unique=new Map();let identities=0;
 for(const row of rows){const path=row.path.replaceAll('\\','/'),bytes=await readFile(path),sha256=_sha(bytes);assert.equal(sha256,row.sha256,path);if(frozen.has(path))assert.equal(sha256,frozen.get(path),'Frozen input '+path);await writeFile(archive+'/sourceStore/'+sha256,bytes);unique.set(path,{path,sha256,snapshot:archive+'/sourceStore/'+sha256});identities++;}
 await _save(archive+'/manifest.json',{output,identities,ordinary,specific,files:[...unique.values()]});return {identities,files:unique.size,ordinary,specific};
}
/** Execute the finite all-five migration functional matrix against an isolated real Worker build.
 * @param {string} configPath Frozen gates,source checkpoint,staged metadata,GPU threshold and evidence paths.
 * @returns {Promise<void>} Original native assertions/results plus per-gate compiled-source archives;no performance measurement or product promotion.
 * @throws {Error} Changed source,unavailable GPU,failed gate or native process timeout,after retaining progress. Failed runs are never automatically repeated.
 */
export async function main(configPath){
 const c=await _json(configPath),out=c.outputDirectory;await mkdir(out,{recursive:true});const lock=await open(out+'/controllerLock.json','wx');await lock.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),configPath})+'\n');await lock.close();
 const checkpoint=await _json(c.sourceCheckpoint),frozen=new Map(checkpoint.files.map(row=>[row.path,row.sha256])),buildBytes=await readFile(c.buildMetadata),buildSha=_sha(buildBytes),build=JSON.parse(buildBytes),state={status:'running',pid:process.pid,startedAt:new Date().toISOString(),configPath,configurationSha256:_sha(await readFile(configPath)),checkpointSha256:_sha(await readFile(c.sourceCheckpoint)),stagedBuildSha256:buildSha,total:c.gates.length+(c.retained??[]).length,completed:[],active:null};
 /** Verify the exact frozen closure at each test boundary,without touching any running Scene. @returns {Promise<void>} Matching sources and staged output. @throws {Error} Identity mismatch. */
 async function _verify(){for(const [path,sha256]of frozen)assert.equal(_sha(await readFile(path)),sha256,path);for(const row of [...build.sources,...build.outputs])assert.equal(_sha(await readFile(row.path)),row.sha256,row.path);}
 await _save(out+'/progress.json',state);
 try{
  for(const retained of c.retained??[]){await _verify();assert.equal(_sha(await readFile(retained.result)),retained.resultSha256,retained.result);const result=await _json(retained.result);assert.ok(result.status==='passed'||result.passed===true);assert.equal(retained.code,0);const row={...retained,reusedNative:true,archive:await _archive(retained.result.slice(0,retained.result.lastIndexOf('/')),out+'/'+retained.name,buildSha,frozen)};state.completed.push(row);await _save(out+'/progress.json',state);console.log('Verified retained native '+retained.name+' without another browser run.');}
  for(const gate of c.gates){
   await _verify();const gpu=await _gpu();state.entryGpu=gpu;if(gpu.split(/\r?\n/).some(line=>Number(line.split(',')[0])>=c.maximumEntryGpuPercent)){state.status='waitingForGpu';await _save(out+'/progress.json',state);throw new Error('Whole-card GPU is above the frozen entry threshold;no native gate launched.');}
   const before=await _directories(gate.resultRoot),archive=out+'/'+gate.name;await mkdir(archive,{recursive:true});state.active={name:gate.name,startedAt:new Date().toISOString(),gpu};await _save(out+'/progress.json',state);console.log('Starting '+gate.name);
   const row={...state.active,log:archive+'/host.log',...await _run(gate,archive+'/host.log',c.maximumGateDurationMs),finishedAt:new Date().toISOString()},after=await _directories(gate.resultRoot),created=[...after].filter(name=>!before.has(name));
   state.completed.push(row);state.active=null;await _save(out+'/progress.json',state);assert.equal(created.length,1,'One independently retained native result directory for '+gate.name);const nativeDirectory=gate.resultRoot+'/'+created[0];row.result=nativeDirectory+'/'+gate.resultFile;
   const result=await _json(row.result);row.nativeStatus=result.status??result.passed;row.resultSha256=_sha(await readFile(row.result));row.archive=await _archive(nativeDirectory,archive,buildSha,frozen);await _save(out+'/progress.json',state);
   assert.equal(row.code,0,gate.name+' host exit');assert.equal(row.watchdogExpired,false,gate.name+' watchdog');assert.ok(result.status==='passed'||result.passed===true,gate.name+' native assertions');await _verify();console.log('Passed '+gate.name);
  }
  state.status='completed';state.finishedAt=new Date().toISOString();await _save(out+'/progress.json',state);console.log('Completed '+state.completed.length+' native functional groups;performance deferred.');
 }catch(error){if(state.status!=='waitingForGpu')state.status='failed';state.failure=error.stack??String(error);state.finishedAt=new Date().toISOString();await _save(out+'/progress.json',state);throw error;}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}}
