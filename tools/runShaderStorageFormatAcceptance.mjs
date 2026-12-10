import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Run original storage-format metadata/native admission and actual per-format texel acceptance.
 * @param {string} configPath JSON with outputDirectory,observationOnly and,for verification,expectedOutcomes[{index,outcome,message?,bytes?}].
 * @returns {Promise<void>} Retained source/bundle identities,real native results and explicit observation/acceptance status.
 * @throws {Error} Build/runtime/assertion failure after preserving available results;never automatically retries.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),out=resolve(projectRoot,config.outputDirectory);
  await mkdir(out,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'shaderStorageFormats/worker':'tests/browser/shaderStorageFormats/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,platform:'browser',format:'esm',target:'es2022',metafile:true,loader:{'.wgsl':'text'}});
  const sources=[],saved=new Set();await mkdir(resolve(out,'sourceStore'),{recursive:true});
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tests/render/gpu/ShaderLayoutCaches.test.ts','tools/runShaderStorageFormatAcceptance.mjs','tools/projectTools.mjs','tools/projectConfig.json',configPath,'artifacts/migration/shaderContractAudit/reference/WebGPUShaderInterfaceManifestSpec.js']){
    const bytes=await readFile(resolve(projectRoot,path)),sha256=createHash('sha256').update(bytes).digest('hex');
    if(!saved.has(sha256)){await writeFile(resolve(out,'sourceStore',sha256),bytes,{flag:'wx'});saved.add(sha256);}
    sources.push({path,sha256,snapshot:`sourceStore/${sha256}`});
  }
  await writeFile(resolve(out,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n',{flag:'wx'});
  const report={status:'running',scope:'Original storage format metadata and actual native consumption;not original private Manifest execution or Scene performance.',errors:[]};
  let host,browser,timer;
  try{
    host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});
    /** Bound native test lifetime;closing the browser preserves the resulting runtime failure. */
    timer=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},project.tests.browserTimeoutMs);
    const page=await browser.newPage();
    /** Record actual page exceptions independently of the Worker's result protocol. */
    page.on('pageerror',error=>report.errors.push(error.message));
    /** Match existing native gates:console errors are unexpected failures. */
    page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    await page.goto(host.url+'/tests/browser/shaderLayouts/index.html');
    /** The page hosts the actual native Worker and returns only its final result;no per-frame observer. */
    report.actual=await page.evaluate(()=>new Promise((done,reject)=>{
      const worker=new Worker('/testAssets/shaderStorageFormats/worker.js',{type:'module'});
      /** Forward completion or original native failure without manufacturing pass results. */
      worker.onmessage=event=>{worker.terminate();if(event.data.type==='failure')reject(new Error(event.data.message));else done(event.data.result);};
      /** A module load failure is not a completed observation. */
      worker.onerror=event=>{worker.terminate();reject(new Error(event.message));};worker.postMessage({type:'run'});
    }));
    const actual=report.actual;
    assert.ok([actual.adapter.vendor,actual.adapter.architecture,actual.adapter.description].some(value=>value.length>0));
    assert.equal(/software|warp|swiftshader/i.test(JSON.stringify(actual.adapter)),false);
    assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);assert.equal(actual.scopes.balance,0);assert.ok(actual.scopes.pushes>0);
    assert.equal(actual.cases.length,23);assert.equal(new Set(actual.cases.map(row=>row.index)).size,23);assert.equal(actual.submits,1);assert.equal(actual.recovered,true);
    assert.deepEqual(actual.remaining,{buffers:0,textures:0,registry:0});
    if(config.observationOnly){report.status='observed_not_accepted';}
    else{
      assert.equal(config.expectedOutcomes.length,23);
      for(const feature of config.forbiddenDeviceFeatures)assert.equal(actual.deviceFeatures.includes(feature),false,feature);
      for(const expected of config.expectedOutcomes){
        const row=actual.cases.find(value=>value.index===expected.index);assert.ok(row,JSON.stringify(expected));
        assert.equal(row.outcome,expected.outcome,JSON.stringify(row));
        if(expected.message!==undefined)assert.match(row.message,new RegExp(expected.message),JSON.stringify(row));
        if(expected.bytes!==undefined)assert.deepEqual(row.bytes,expected.bytes,JSON.stringify(row));
      }
      report.status='passed';
    }
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{
    if(timer!==undefined)clearTimeout(timer);
    await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);
    console.log('Storage format '+report.status+': '+resolve(out,'results.json'));
  }
}

try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
