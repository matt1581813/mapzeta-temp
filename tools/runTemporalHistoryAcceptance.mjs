import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer,projectRoot} from './projectTools.mjs';

/** Run actual six-target history storage and submit/discard/retirement pixels on a transferred Worker canvas.
 * @param {string} configPath Existing native browser/deadline configuration.
 * @returns {Promise<void>} Retained source identity,actual native results and unfavorable failures.
 * @throws {Error} Compilation,native,pixel,history or lifecycle failure after evidence is saved.
 */
export async function main(configPath){
 const c=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/temporalHistory/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});await writeFile(resolve(output,'buildMetadata.json'),await readFile(c.build.metadataPath));const report={status:'running',scope:'Original temporal history target/accepted-submit owner with native pixels; not ordinary motion/reactive or TAA quality acceptance',errors:[]};let host,browser,watchdog;
 try{
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'temporalHistory/worker':'tests/browser/temporalHistory/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runTemporalHistoryAcceptance.mjs','tests/browser/temporalHistory/index.html','package-lock.json'])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:c.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.tests.browserTimeoutMs);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));await page.goto(host.url+'/tests/browser/temporalHistory/index.html');await page.waitForFunction(()=>window.run!==undefined);report.actual=await page.evaluate(()=>window.run());assert.equal(report.actual.gates.length,7);assert.deepEqual(report.actual.formats,['rg16float','rg32float','rgba32float','r32float','rgba32float','r32float']);assert.equal(report.actual.byteLength,16*8*52);assert.deepEqual(report.actual.errors,[]);assert.deepEqual(report.actual.final,{textures:0,buffers:0,registry:0});assert.deepEqual(report.errors,[]);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write('Temporal history acceptance: '+resolve(output,'results.json')+'\n');}
}
try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}
