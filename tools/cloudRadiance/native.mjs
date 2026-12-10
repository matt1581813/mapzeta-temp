import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright-core';
import {startServer,closeServer} from '../projectTools.mjs';
import {compare} from './compare.mjs';

const root=process.cwd(),configPath=process.argv[2],config=JSON.parse(await readFile(configPath,'utf8'));
const base='artifacts/migration/cloudRadiance',id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=path.join(base,'native',id),budgetPath=path.join(base,'nativeBudget.json');
await mkdir(directory,{recursive:true});
const report={status:'preflight',errors:[],scope:'C1 original planet integration and production paired-world integration;Cloud/Shadow Scene passes and ordinary Viewer remain pending.'};
let host,browser,watchdog,budget;
const json=value=>JSON.stringify(value,(_key,item)=>typeof item==='number'&&!Number.isFinite(item)?String(item):item,2)+'\n';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

/** Bound this task's retained evidence and isolated build before native work. */
async function directoryBytes(folder){
 let bytes=0;
 for(const entry of await readdir(folder,{withFileTypes:true})){
  const file=path.join(folder,entry.name);
  if(entry.isDirectory())bytes+=await directoryBytes(file);
  else bytes+=(await readFile(file)).length;
 }
 return bytes;
}

/** Preserve generated WGSL even when a worker reports a native failure. */
async function saveWorker(name,raw){
 await writeFile(path.join(directory,name+'Raw.json'),json(raw));
 const shaders=(raw.result??raw.evidence)?.shaders??[];
 for(let i=0;i<shaders.length;i++)await writeFile(path.join(directory,name+'Shader'+i+'.wgsl'),typeof shaders[i]==='string'?shaders[i]:shaders[i].code);
 if(raw.error)throw new Error(name+': '+raw.error);
 console.log(name+' completed; '+shaders.length+' shader modules preserved.');
 return raw.result;
}

try{
 try{budget=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;budget={revision:4,maximumLaunches:4,launches:[]};}
 if(budget.closed||budget.launches.length>=4||config.maximumNativeLaunches!==4||config.nativeDeadlineMs!==120000)throw new Error('Independent C1 native budget is closed, exhausted, or differs from 4 × 120s.');
 const metadata=[];
 for(const file of ['candidateBuild.json','referenceBuild.json'])metadata.push(JSON.parse(await readFile(path.join(base,file),'utf8')));
 const closure=new Set([configPath,'package-lock.json',...['build.mjs','buildReference.mjs','native.mjs','compare.mjs'].map(name=>'tools/cloudRadiance/'+name),...['index.html','referenceWorker.mjs','referenceKernel.mjs','physicalSignals.mjs','sceneWorker.mjs','NativeConsumer.mjs','entry.wgsl','planetField.wgsl'].map(name=>'tests/browser/cloudRadiance/'+name),...['scenarios.mjs','inputs.mjs','frozenInputs.json','physicalSource.json','baselineWorld.json'].map(name=>'tests/fixtures/cloudRadiance/'+name),...['candidateBuild.json','referenceBuild.json'].map(name=>path.join(base,name)),...['local_weather.png','turbulence.png','shape.bin','shape_detail.bin','stbn.bin','physicalLuts.json'].map(name=>path.join(config.stage,'assets',name))]);
 for(const build of metadata)for(const source of build.sources){const bytes=await readFile(source.path);if(bytes.length!==source.bytes||sha(bytes)!==source.sha256)throw new Error('Stale build input/output: '+source.path);closure.add(source.path);}
 const sourceStore=path.join(directory,'sourceStore'),snapshot=[];await mkdir(sourceStore,{recursive:true});
 for(const file of closure){const bytes=await readFile(file),sha256=sha(bytes),store=path.join(sourceStore,sha256);try{await writeFile(store,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}if(sha(await readFile(store))!==sha256)throw new Error('SourceStore SHA mismatch: '+file);snapshot.push({path:file,bytes:bytes.length,sha256});}
 await writeFile(path.join(directory,'snapshot.json'),json({capturedAt:new Date().toISOString(),sourceStore:'sourceStore',snapshot}));await writeFile(path.join(directory,'config.json'),json(config));
 const retainedBytes=await directoryBytes(base)+await directoryBytes(config.stage);report.retainedBytes=retainedBytes;if(retainedBytes>512*1024*1024)throw new Error('C1 evidence/build exceeds 512MiB.');
 host=await startServer('127.0.0.1',0,path.resolve(root,config.stage));
 const routes=[['/tests/browser/cloudRadiance/index.html','tests/browser/cloudRadiance/index.html'],...['sceneWorker.js','referenceWorker.js',...['local_weather.png','turbulence.png','shape.bin','shape_detail.bin','stbn.bin','physicalLuts.json'].map(name=>'assets/'+name)].map(name=>['/dist/'+name,path.join(config.stage,name)])];
 report.http=[];
 for(const [route,file] of routes){const response=await fetch(host.url+route);if(!response.ok)throw new Error('HTTP preflight '+response.status+': '+route);const bytes=new Uint8Array(await response.arrayBuffer()),sha256=sha(bytes),expected=sha(await readFile(file));if(sha256!==expected)throw new Error('HTTP source identity mismatch: '+route);report.http.push({route,bytes:bytes.length,sha256});}
 const telemetry=execFileSync('nvidia-smi',['--query-gpu=utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true});await writeFile(path.join(directory,'gpuPreflight.txt'),telemetry);
 if(telemetry.trim().split('\n').some(row=>Number(row.split(',')[0])>=60)){report.status='blocked';throw new Error('GPU >=60%;native not started. No polling or retry.');}
 budget.launches.push({id,start:new Date().toISOString(),deadlineMs:config.nativeDeadlineMs});await writeFile(budgetPath,json(budget));report.status='running';
 browser=await chromium.launch({executablePath:config.browserExecutable,headless:true});
 watchdog=setTimeout(()=>{report.deadline=true;void browser.close().catch(error=>report.errors.push('Deadline browser close: '+error.message));},config.nativeDeadlineMs);
 const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));await page.goto(host.url+'/tests/browser/cloudRadiance/index.html');
 const reference=await saveWorker('reference',await page.evaluate(()=>new Promise((resolve,reject)=>{const worker=new Worker('/dist/referenceWorker.js',{type:'module'});worker.onmessage=event=>{worker.terminate();resolve(event.data);};worker.onerror=event=>{worker.terminate();reject(new Error(event.message));};worker.postMessage({});})));
 if(reference.float32Filterable!==true)throw new Error('Original RGBA32 linear atlas comparison blocked: actual float32-filterable feature missing.');
 const candidate=await saveWorker('candidate',await page.evaluate(()=>new Promise((resolve,reject)=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=8;document.body.append(canvas);const worker=new Worker('/dist/sceneWorker.js',{type:'module'}),offscreen=canvas.transferControlToOffscreen();worker.onmessage=event=>{worker.terminate();canvas.remove();resolve(event.data);};worker.onerror=event=>{worker.terminate();canvas.remove();reject(new Error(event.message));};worker.postMessage({canvas:offscreen},[offscreen]);})));
 clearTimeout(watchdog);watchdog=undefined;await browser.close();browser=undefined;await closeServer(host.server);host=undefined;
 report.comparison=compare(reference,candidate,config.thresholds,JSON.parse(await readFile('tests/fixtures/cloudRadiance/baselineWorld.json','utf8')));
 if(report.errors.length||!report.comparison.passed)throw new Error('C1 numerical or lifecycle comparison failed;see collected raw failures.');
 report.status='passed';budget.closed=true;budget.closedReason='First full C1 pass;unused native launches closed.';
}catch(error){if(report.status!=='blocked')report.status='failed';report.failure=error.stack??String(error);process.exitCode=1;
}finally{
 if(watchdog)clearTimeout(watchdog);if(browser)await browser.close();if(host)await closeServer(host.server);
 if(budget?.launches.some(launch=>launch.id===id)){const launch=budget.launches.find(launch=>launch.id===id);launch.finished=new Date().toISOString();launch.status=report.status;await writeFile(budgetPath,json(budget));}
 await writeFile(path.join(directory,'results.json'),json(report));console.log(path.join(directory,'results.json'));if(report.failure)console.error(report.failure);
}
