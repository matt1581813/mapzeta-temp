import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Run a bounded actual native resource-boundary observation or acceptance.
 * @param {string} configPath JSON with outputDirectory and observationOnly;false also requires declared expectedOutcomes[{index,outcome,stage?}].
 * @returns {Promise<void>} Retained actual results/source identities;observed mode never reports a passing contract.
 * @throws {Error} Native/runtime/assertion failure after retaining all available results;no automatic retries.
 * Modification: Codex,2026-11-01;retain console errors as well as page/native failures so unhandled test failures cannot hide behind a valid final reply.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),out=resolve(c.outputDirectory);await mkdir(out,{recursive:true});const built=await build({absWorkingDir:projectRoot,entryPoints:{'shaderResourceBoundaries/worker':'tests/browser/shaderResourceBoundaries/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,platform:'browser',format:'esm',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runShaderResourceBoundaryAcceptance.mjs',configPath])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});await writeFile(resolve(out,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n',{flag:'wx'});
 const report={status:'running',scope:'Actual original resource-boundary diagnostics;not Scene performance or original private Manifest execution.',errors:[]};let host,browser,timer;
 try{
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});timer=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},project.tests.browserTimeoutMs);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));/** Match the existing native gates:console errors from owned page/Worker execution are real test failures. */page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});await page.goto(host.url+'/tests/browser/shaderLayouts/index.html');report.actual=await page.evaluate(()=>new Promise((done,reject)=>{const worker=new Worker('/testAssets/shaderResourceBoundaries/worker.js',{type:'module'});/** Preserve real Worker completion/failure;no observer enters a renderer frame. */worker.onmessage=event=>{worker.terminate();if(event.data.type==='failure')reject(new Error(event.data.message));else done(event.data.result);};/** A failed module is not a completed observation. */worker.onerror=event=>{worker.terminate();reject(new Error(event.message));};worker.postMessage({type:'run'});}));
  const a=report.actual;assert.ok([a.adapter.vendor,a.adapter.architecture,a.adapter.description].some(value=>value.length>0));assert.equal(/software|warp|swiftshader/i.test(JSON.stringify(a.adapter)),false);assert.deepEqual(a.errors,[]);assert.deepEqual(report.errors,[]);assert.equal(a.scopes.balance,0);assert.ok(a.scopes.pushes>0);assert.deepEqual(a.remaining,{buffers:0,textures:0,registry:0});assert.deepEqual(a.values,[11,23,47,89]);assert.equal(a.submits,1);assert.equal(a.recovered,true);assert.equal(a.sameExtraSampler,true);assert.equal(a.cases.length,17);
  if(c.observationOnly){report.status='observed_not_accepted';}else{assert.equal(c.expectedOutcomes.length,17);for(const expected of c.expectedOutcomes){const actual=a.cases.find(row=>row.index===expected.index);assert.equal(actual.outcome,expected.outcome,JSON.stringify(actual));if(expected.stage!==undefined)assert.equal(actual.stage,expected.stage,JSON.stringify(actual));if(expected.message!==undefined)assert.match(actual.message,new RegExp(expected.message),JSON.stringify(actual));}report.status='passed';}
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}finally{if(timer!==undefined)clearTimeout(timer);await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Resource boundary '+report.status+': '+resolve(out,'results.json'));}
}

try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
