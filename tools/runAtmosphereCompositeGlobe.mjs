import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,projectRoot,startServer,closeServer} from './projectTools.mjs';
import {verifyOrdinaryAtmosphereGlobe} from './runAtmosphereCompositeAcceptance.mjs';

/** Complete only the original not-yet-verified globe subchain after its diagnostic optional-view fix.
 * @param {string} configPath Ordinary project/browser settings plus independent output directory.
 * @returns {Promise<void>} Original unchanged globe assertions,source/runtime identities and normal cleanup.
 * @throws Consumed budget,actual original assertion/native failure;failed runs are retained without retry.
 */
export async function main(configPath){
  const c=await readProjectConfig(configPath),root='artifacts/migration/atmospherePhaseCache/regressions/compositeProbeFix',budgetPath=root+'/budget.json';let budget;try{budget=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}assert.equal(budget?.browserLaunchAttempts??0,0,'The Composite remainder budget is terminal');
  const output=resolve(c.tests.atmosphereCompositeOutputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output+'/sourceStore',{recursive:true});
  const report={status:'preparing',scope:'Only original ordinaryGlobe remainder;not a rerun/pass of the full originalComposite group',errors:[]};let host,browser,watchdog,launched=false;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{'atmosphereComposite/sceneWorker':'tests/browser/atmosphereComposite/sceneWorker.ts','atmosphereComposite/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runAtmosphereCompositeGlobe.mjs','tools/runAtmosphereCompositeAcceptance.mjs','tests/browser/atmosphereComposite/index.html',root+'/plan.md','package-lock.json']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=output+'/sourceStore/'+sha256;await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}
    await writeFile(output+'/testBuildMetadata.json',JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
    host=await startServer('127.0.0.1',0);launched=true;await writeFile(budgetPath,JSON.stringify({status:'launching',browserLaunchAttempts:1,output,automaticRepeatAllowed:false},null,2)+'\n');browser=await chromium.launch({executablePath:c.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},180000);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});await page.goto(host.url+'/tests/browser/atmosphereComposite/index.html');await page.waitForFunction(()=>typeof window.initialize==='function');
    await verifyOrdinaryAtmosphereGlobe(page,output,report,{atmosphere:{enabled:true,quality:'standard'},light:{kind:'directional',direction:[-1,0,0],illuminanceLux:50000,color:[1,1,1]}});assert.deepEqual(report.errors,[]);for(const source of sources)assert.equal(createHash('sha256').update(await readFile(source.path)).digest('hex'),source.sha256,source.path);report.status='passed_original_globe_remainder';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{clearTimeout(watchdog);await writeFile(output+'/results.json',JSON.stringify(report,null,2)+'\n');if(launched)await writeFile(budgetPath,JSON.stringify({status:'terminal_'+report.status,browserLaunchAttempts:1,output,automaticRepeatAllowed:false},null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Original Composite globe remainder: '+output);}
}
try{await main(process.argv[2]??'tools/atmosphereCompositeGlobeConfig.json');}catch(error){console.error(error);process.exitCode=1;}
