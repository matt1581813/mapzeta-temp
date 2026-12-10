import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** @private Await an actual native latch or accepted quality, retaining all sampled owner/medium states on failure.
 * @param {import('playwright-core').Page} page Real ordinary Viewer with the isolated native test port.
 * @param {{held:boolean,quality?:string,timeoutMs:number,pollMs:number}} expected Actual publication/latch and finite wall-clock bounds.
 * @param {object[]} states Retained native metadata samples, including failure cursors.
 * @returns {Promise<object>} Actual matching state; this is a functional ownership gate, not a performance sample.
 * @throws {Error} The native transition fails to complete within the fixed deadline.
 */
async function _wait(page,expected,states){const started=Date.now();while(Date.now()-started<expected.timeoutMs){const state=await page.evaluate(()=>window.probe('state'));states.push({elapsedMs:Date.now()-started,...state});if(expected.held?state.held:state.environment.status==='ready'&&state.environment.requested.atmosphere.quality===expected.quality&&state.environment.activeRevision===state.environment.revision)return state;await delay(expected.pollMs);}throw new Error('Native quality transition did not settle: '+JSON.stringify(states.at(-1)));}

/** Verify superseded real medium preparation through all three public quality presets and actual Worker submissions.
 * @param {string} configPath Ordered real-native quality pairs, fixed deadlines and retained output directory.
 * @returns {Promise<void>} Source-bound transition/retirement results in a unique directory.
 * @throws {Error} Native failure, lost latest-quality demand, leaked ownership or unexpected WebGPU/page error; failed samples remain retained.
 */
export async function main(configPath){const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),out=resolve(c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(resolve(out,'sourceStore'),{recursive:true});const report={status:'running',scope:'Native superseded-medium lifecycle,not FPS or image quality',cases:[],errors:[]};let browser,host,page,watchdog,initialized=false,held=false;
 try{
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'atmosphereHdrComposition/sceneWorker':'tests/browser/atmosphereHdrComposition/sceneWorker.ts','atmosphereHdrComposition/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runAtmosphereQualityAcceptance.mjs','tests/browser/atmosphereHdrComposition/index.html',project.build.metadataPath,'package-lock.json']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(out,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}await writeFile(resolve(out,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');await writeFile(resolve(out,'config.json'),JSON.stringify(c,null,2)+'\n');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.maximumMs);page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
  for(const pair of c.cases){const row={...pair,states:[]};report.cases.push(row);await page.goto(host.url+'/tests/browser/atmosphereHdrComposition/index.html');await page.waitForFunction(()=>window.initialize!==undefined);row.initial=await page.evaluate(()=>window.initialize({environment:{}}));initialized=true;await page.evaluate(()=>window.probe('holdMediumPreparation'));held=true;
   await page.evaluate(quality=>window.viewer.scene.configureEnvironment({atmosphere:{enabled:true,quality},sky:true,sunBloom:false}),pair.first);row.held=await _wait(page,{held:true,timeoutMs:c.transitionTimeoutMs,pollMs:c.pollMs},row.states);await page.evaluate(quality=>window.viewer.scene.configureEnvironment({atmosphere:{enabled:true,quality},sky:true,sunBloom:false}),pair.replacement);row.superseded=await page.evaluate(()=>window.probe('state'));assert.equal(row.superseded.preparation.desiredQuality,pair.replacement);assert.equal(row.superseded.held,true);await page.evaluate(()=>window.probe('releaseMediumPreparation'));held=false;
   row.ready=await _wait(page,{held:false,quality:pair.replacement,timeoutMs:c.transitionTimeoutMs,pollMs:c.pollMs},row.states);assert.equal(row.ready.preparation.activeQuality,pair.replacement);assert.ok(row.ready.preparation.mediumStatistics.staleMedium>=1,'The old native generation must really be discarded');assert.ok(row.ready.serial>row.superseded.serial);assert.deepEqual(await page.evaluate(()=>window.errors),[]);
   row.final=await page.evaluate(async()=>{await window.model.destroy();await window.viewer.scene.configureEnvironment({});await window.waitFrames(3);return window.probe('state');});assert.deepEqual(row.final.resources,{textures:0,buffers:0,registry:0});for(const name of ['pending','admissionOutstanding','remoteInFlight','localInFlight','ownedRequests','sharedSubscribers','sharedEntries'])assert.equal(row.final.requests[name],0,name);const closed=Promise.all(page.workers().map(worker=>new Promise(resolve=>worker.once('close',resolve))));await page.evaluate(()=>window.viewer.destroy());await closed;initialized=false;row.workersClosed=true;row.status='passed';await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log('Native quality transition passed: '+pair.first+' -> '+pair.replacement);
  }
  assert.deepEqual(report.errors,[]);assert.notEqual(report.watchdogExpired,true);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);process.exitCode=1;}
 finally{if(initialized&&page!==undefined)try{if(held)await page.evaluate(()=>window.probe('releaseMediumPreparation'));await page.evaluate(async()=>{await window.model.destroy();await window.viewer.scene.configureEnvironment({});await window.waitFrames(3);});report.failureFinal=await page.evaluate(()=>window.probe('state'));await page.evaluate(()=>window.viewer.destroy());}catch(error){report.teardownError=String(error);}if(watchdog!==undefined)clearTimeout(watchdog);if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n');console.log('Atmosphere quality acceptance: '+resolve(out,'results.json'));}
}
try{await main(process.argv[2]??'tools/atmosphereQualityConfig.json');}catch(error){console.error(error);process.exitCode=1;}
