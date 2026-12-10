import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Verify real shader interface receiving boundaries and a positive readonly/MSAA texture readback.
 * @param {string} configPath JSON with outputDirectory,observationOnly and fixed expectedOutcomes[{key,index,outcome,stage,message?,layoutAccepted?}].
 * @returns {Promise<void>} Retained complete source/JS and actual native result;observation never reports contract pass.
 * @throws {Error} Build/runtime/assertion failure after retaining available evidence;no automatic repeat.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),out=resolve(projectRoot,config.outputDirectory);
  await mkdir(out,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'shaderInterfaceBoundaries/worker':'tests/browser/shaderInterfaceBoundaries/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,platform:'browser',format:'esm',target:'es2022',metafile:true,loader:{'.wgsl':'text'}});
  const sources=[],saved=new Set();await mkdir(resolve(out,'sourceStore'),{recursive:true});
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tests/render/gpu/ShaderLayoutCaches.test.ts','tests/render/gpu/DrawBindingCompiler.test.ts','tests/render/gpu/ShaderCompiler.test.ts','tools/runShaderInterfaceBoundaryAcceptance.mjs','tools/projectTools.mjs','tools/projectConfig.json',configPath,'artifacts/migration/shaderContractAudit/reference/WebGPUShaderInterfaceManifestSpec.js']){
    const bytes=await readFile(resolve(projectRoot,path)),sha256=createHash('sha256').update(bytes).digest('hex');
    if(!saved.has(sha256)){await writeFile(resolve(out,'sourceStore',sha256),bytes,{flag:'wx'});saved.add(sha256);}
    sources.push({path,sha256,snapshot:`sourceStore/${sha256}`});
  }
  await writeFile(resolve(out,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n',{flag:'wx'});
  const report={status:'running',scope:'Original interface semantics adapted to actual Source/native layout/pipeline consumers;not original Manifest execution or scene performance.',errors:[]};
  let host,browser,timer;
  try{
    host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});
    /** Bound the actual host/native lifetime without altering renderer scheduling. */
    timer=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},project.tests.browserTimeoutMs);
    const page=await browser.newPage();
    /** A page exception fails this gate independently of the Worker completion protocol. */
    page.on('pageerror',error=>report.errors.push(error.message));
    /** Native expected failures must be scoped;unhandled console errors remain failures. */
    page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    await page.goto(host.url+'/tests/browser/shaderLayouts/index.html');
    /** Start the actual Worker once and return only its completed native report. */
    report.actual=await page.evaluate(()=>new Promise((done,reject)=>{
      const worker=new Worker('/testAssets/shaderInterfaceBoundaries/worker.js',{type:'module'});
      /** Forward actual completion or the original unexpected failure. */
      worker.onmessage=event=>{worker.terminate();if(event.data.type==='failure')reject(new Error(event.data.message));else done(event.data.result);};
      /** Module loading failure cannot count as native rejection of a fixture. */
      worker.onerror=event=>{worker.terminate();reject(new Error(event.message));};worker.postMessage({type:'run'});
    }));
    const actual=report.actual;
    assert.ok([actual.adapter.vendor,actual.adapter.architecture,actual.adapter.description].some(value=>value.length>0));assert.equal(/software|warp|swiftshader/i.test(JSON.stringify(actual.adapter)),false);
    assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);assert.equal(actual.scopes.balance,0);assert.ok(actual.scopes.pushes>0);
    assert.equal(actual.cases.length,15);assert.equal(new Set(actual.cases.map(row=>row.key)).size,15);assert.equal(actual.recovered,true);
    assert.deepEqual(actual.positive,{bytes:[51,255,64,255],submits:1});assert.equal(actual.submits,1);assert.deepEqual(actual.remaining,{buffers:0,textures:0,registry:0});
    if(config.observationOnly){report.status='observed_not_accepted';}
    else{
      assert.equal(config.expectedOutcomes.length,15);
      for(const expected of config.expectedOutcomes){
        const row=actual.cases.find(value=>value.key===expected.key);assert.ok(row,JSON.stringify(expected));
        assert.equal(row.index,expected.index,JSON.stringify(row));assert.equal(row.outcome,expected.outcome,JSON.stringify(row));assert.equal(row.stage,expected.stage,JSON.stringify(row));
        if(expected.message!==undefined)assert.match(row.message,new RegExp(expected.message),JSON.stringify(row));
        if(expected.layoutAccepted!==undefined)assert.equal(row.layoutAccepted,expected.layoutAccepted,JSON.stringify(row));
      }
      report.status='passed';
    }
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{
    if(timer!==undefined)clearTimeout(timer);await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Interface boundary '+report.status+': '+resolve(out,'results.json'));
  }
}

try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
