import {readFile,writeFile,mkdir,open} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';

/** @private Identify exact frozen configuration/ordinary build bytes. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Preserve an independently recoverable progress boundary. */
async function _save(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Run one existing browser gate,retaining its complete output and a finite host-process watchdog. */
async function _run(gate,output,maximumDurationMs){const log=await open(output,'wx'),startedAt=new Date().toISOString(),child=spawn(process.execPath,gate.args,{cwd:process.cwd(),stdio:['ignore',log.fd,log.fd],windowsHide:true});let timer,watchdogExpired=false;try{const status=await new Promise((complete,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>complete({code,signal}));/** The bounded acceptance process is owned by this runner;this timer never interacts with a Scene frame. */timer=setTimeout(()=>{watchdogExpired=true;child.kill();},maximumDurationMs);});return {name:gate.name,log:output,startedAt,finishedAt:new Date().toISOString(),pid:child.pid,...status,watchdogExpired};}finally{if(timer!==undefined)clearTimeout(timer);await log.close();}}
/** Execute the frozen finite browser-gate list sequentially against this exact ordinary build.
 * @param {string} configPath Frozen commands,unique evidence directory,one exact-SHA reuse and per-gate host timeout.
 * @returns {Promise<void>} Actual gate outputs,exit codes,process identities and complete/failed progress;no gate is silently retried.
 * @throws {Error} Changed source identity,native process failure or a failed gate,after saving all completed and unfavorable results.
 */
export async function main(configPath){const c=JSON.parse(await readFile(configPath,'utf8')),out=c.outputDirectory;await mkdir(out,{recursive:true});const ordinary=JSON.parse(await readFile('artifacts/framework/buildMetadata.json','utf8'));for(const item of [...ordinary.sources,...ordinary.outputs])assert.equal(_sha(await readFile(item.path)),item.sha256,item.path);for(const reuse of c.reuse){const result=JSON.parse(await readFile(reuse.result,'utf8'));assert.equal(result.status,'passed');const metadata=JSON.parse(await readFile(reuse.result.replace('results.json','testBuildMetadata.json'),'utf8'));for(const item of metadata.sources)assert.equal(_sha(await readFile(item.path)),item.sha256,item.path);}
 const state={status:'running',startedAt:new Date().toISOString(),configPath,configurationSha256:_sha(await readFile(configPath)),ordinaryBuildSha256:_sha(await readFile('artifacts/framework/buildMetadata.json')),total:c.gates.length,reuse:c.reuse,completed:[],active:undefined};await _save(out+'/progress.json',state);
 for(const gate of c.gates){state.active={name:gate.name,startedAt:new Date().toISOString()};await _save(out+'/progress.json',state);console.log('Starting '+gate.name);const row=await _run(gate,out+'/'+gate.name.replace(':','-')+'.log',c.maximumGateDurationMs);state.completed.push(row);state.active=undefined;if(row.code!==0||row.watchdogExpired){state.status='failed';state.finishedAt=new Date().toISOString();await _save(out+'/progress.json',state);throw new Error('Browser gate failed;preserved without retry: '+gate.name);}await _save(out+'/progress.json',state);console.log('Passed '+gate.name);}
 for(const item of [...ordinary.sources,...ordinary.outputs])assert.equal(_sha(await readFile(item.path)),item.sha256,item.path);state.status='completed';state.finishedAt=new Date().toISOString();await _save(out+'/progress.json',state);console.log('Completed '+state.completed.length+' fresh gates and '+c.reuse.length+' exact-SHA reused gate(s).');}
try{await main(process.argv[2]??'artifacts/migration/firstReleaseAudit/regressionPlan.json');}catch(error){console.error(error);process.exitCode=1;}
