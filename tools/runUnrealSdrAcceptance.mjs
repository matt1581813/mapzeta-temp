import assert from "node:assert/strict";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** Accept original internalUE manual-SDR numerical/LUT/output behavior on the real Backend/FrameTransaction.
 * @param {string} configPath Project native browser, build identity and existing feature tooling settings.
 * @returns {Promise<void>} Source-bound independent HLSL33160cases, LUT32768nodes, output54cases and lifecycle evidence.
 * @throws {Error} Original threshold, native GPU, source, submit/discard, restoration or cleanup failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/unrealSdr/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});await writeFile(resolve(output,'buildMetadata.json'),await readFile(config.build.metadataPath));
  const report={status:'running',errors:[],progress:[],scope:'Independent internalUE5.7.4 Film/grading/manual-SDR real LUT/output; ordinary UE owner integration/MRTmotion/TAA/performance remain pending'};let host,browser,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{'unrealSdr/worker':'tests/browser/unrealSdr/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];
    // The existing fixture server exposes built test assets, not arbitrary tests/fixtures paths.
    const fixture='.tmp/.build/browserTests/unrealSdr/fixtures.json';await writeFile(fixture,await readFile('tests/fixtures/unrealSdr/fixtures.json'));
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runUnrealSdrAcceptance.mjs','tests/browser/unrealSdr/index.html','tests/fixtures/unrealSdr/fixtures.json',fixture,'artifacts/migration/unrealSdr/reference/manifest.json','package-lock.json'])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
    host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},180000);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});await page.goto(host.url+'/tests/browser/unrealSdr/index.html');
    await page.exposeFunction('recordUnrealProgress',item=>{report.progress.push(item);console.log('UE native stage: '+item.stage);});
    report.actual=await page.evaluate(()=>new Promise((resolve,reject)=>{const canvas=document.querySelector('canvas').transferControlToOffscreen(),worker=new Worker('/testAssets/unrealSdr/worker.js',{type:'module'});worker.onmessage=event=>{if(event.data.type==='progress'){void window.recordUnrealProgress(event.data);return;}worker.terminate();if(event.data.type==='failure')reject(new Error(event.data.message));else resolve(event.data.result);};worker.onerror=event=>{worker.terminate();reject(new Error(event.message));};worker.postMessage({canvas},[canvas]);}));
    verifyUnrealSdrAcceptance(report.actual,report.errors);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Internal UE SDR acceptance: '+resolve(output,'results.json'));}
}

/** Verify the retained native UE gate, including the intentional temporal dither contract.
 * Modification: Codex,2026-11-07 — share the original assertions with the bounded dither run.
 * @param {object} a Actual Worker result: adapter, numerical/display cases, transactions, lifetime and final ledgers.
 * @param {string[]} errors Host-observed native/page errors.
 * @returns {void} Throws on any failed assertion; no threshold is inferred from observed results.
 * @throws {Error} A native correctness, transaction, ownership or original numerical assertion fails.
 */
export function verifyUnrealSdrAcceptance(a,errors){
    assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(a.adapter)),false);
    assert.equal(a.numerical.count,33160);assert.equal(a.numerical.lutNodes,32768);assert.equal(a.numerical.settings,7);assert.equal(a.numerical.absoluteTolerance,.00012);assert.equal(a.numerical.relativeTolerance,.0002);assert.ok(a.numerical.maxNormalizedError<=1);assert.deepEqual(a.numerical.failures,[]);assert.equal(a.numerical.serialDelta,1);
    assert.equal(a.display.count,54);assert.equal(a.display.lutNodes,32768);assert.ok(a.display.maxLutCodeError<=1);assert.ok(a.display.maxByteError<=1);assert.equal(a.display.alphaZero,true);
    const t=a.transactions;assert.equal(t.sharedPromise,true);assert.equal(t.aba.serialDelta,1);assert.equal(t.aba.lutEncodes,3);assert.deepEqual(t.aba.pixels[0],t.aba.pixels[2]);assert.notDeepEqual(t.aba.pixels[0],t.aba.pixels[1]);assert.equal(t.stableFrames,24);
    for(const field of ['textures','views','groups','buffers','lutPasses'])assert.equal(t.stableBefore[field],t.stableAfter[field],field+' grew in stable frames');assert.equal(t.stableAfter.submits-t.stableBefore.submits,24);assert.equal(t.stableAfter.outputPasses-t.stableBefore.outputPasses,24);
    // Temporal dither intentionally updates the existing 16-byte slot once per frame.
    assert.equal(t.stableAfter.writes-t.stableBefore.writes,24);
    assert.equal(t.exposureOnly.sameParameters,true);assert.equal(t.exposureOnly.lutEncodes,0);assert.equal(t.exposureOnly.serialDelta,1);for(const field of ['textures','views','groups','buffers'])assert.equal(t.exposureOnly.after[field],t.exposureOnly.before[field]);for(let channel=0;channel<4;channel++)assert.ok(Math.abs(t.exposureOnly.pixel[channel]-t.exposureOnly.expected[channel])<=1);
    assert.equal(t.faults.length,4);for(const fault of t.faults){assert.ok(fault.failure);assert.equal(fault.accepted,fault.fault==='afterSubmit'?1:0);assert.equal(fault.recovered,true);assert.equal(fault.pixel[3],t.aba.pixels[0][3]);for(let channel=0;channel<3;channel++)assert.ok(Math.abs(fault.pixel[channel]-t.aba.pixels[0][channel])<=1,'Recovered A differs beyond one intentional quantization step');}
    assert.match(a.lifetime.partialError,/LUT view failure/);assert.deepEqual(a.lifetime.before,a.lifetime.afterPartial);assert.equal(a.lifetime.cancelled.ok,false);assert.match(a.lifetime.cancelled.error,/destroyed|cancelled|stale|invalidated/);assert.deepEqual(a.lifetime.before,a.lifetime.after);
    for(const state of [a.afterNumerical,a.afterDisplay,a.afterTransactions,a.final])assert.deepEqual(state,{textures:0,buffers:0,registry:0});assert.deepEqual(a.errors,[]);assert.deepEqual(errors,[]);
}
if(process.argv[1]!==undefined&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}}
