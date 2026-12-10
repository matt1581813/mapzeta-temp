import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer,projectRoot} from './projectTools.mjs';

/** Verify exact original projection samples and private frame math in real main/Worker environments.
 * @param {string} configPath Existing browser/deadline configuration.
 * @returns {Promise<void>} Recorded dual-realm numeric evidence; this calculation gate is not ordinary TAA or GPU image acceptance.
 * @throws {Error} Actual build,export,canonical identity,source,phase or inverse mismatch after preserving evidence.
 */
export async function main(configPath){
 const c=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/temporalJitter/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});await writeFile(resolve(output,'buildMetadata.json'),await readFile(c.build.metadataPath));const report={status:'running',scope:'Pure projection calculation and current frame assembly in real main/DedicatedWorker; ordinary TAA not connected',errors:[]};let host,browser,watchdog;
 try{
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'temporalJitter/main':'tests/browser/temporalJitter/evaluateProjectionJitter.ts','temporalJitter/worker':'tests/browser/temporalJitter/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runTemporalJitterAcceptance.mjs','tests/browser/temporalJitter/index.html','artifacts/migration/temporalJitter/reference/originalSamples.json','package-lock.json'])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:c.tests.browserExecutable,headless:false});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.tests.browserTimeoutMs);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));await page.goto(host.url+'/tests/browser/temporalJitter/index.html');await page.waitForFunction(()=>window.run!==undefined);report.actual=await page.evaluate(()=>window.run());const actual=report.actual,original=JSON.parse(await readFile('artifacts/migration/temporalJitter/reference/originalSamples.json','utf8'));assert.equal(actual.canonical,true);assert.equal(actual.worker.workerRealm,true);assert.deepEqual(actual.local,actual.worker.results);assert.equal(actual.local.length,2);for(const value of actual.local){assert.equal(value.stable,true);assert.equal(value.baseUnchanged,true);assert.equal(value.finalIndex,0);assert.ok(value.maximumInverseError<=1e-12);assert.deepEqual(value.samples.map(({phase,pixels,uv})=>({phase,pixels,uv})),original.samples);}assert.deepEqual(report.errors,[]);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write('Temporal jitter acceptance: '+resolve(output,'results.json')+'\n');}
}
try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}
