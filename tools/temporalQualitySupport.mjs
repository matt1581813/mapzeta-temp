import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Prepare the real Scene/Resource and numeric fixture entries with a recoverable source identity.
 * @param {string} repo Actual MapZeta workspace,not the legacy engine.
 * @param {{outputRoot:string,projectConfiguration:string,viewerOptions:{hdrConfiguration:{pipeline:string}}}} config Frozen original dimensions/thresholds and native display selection.
 * @returns {Promise<{output:string,origin:string,browserExecutable:string,close:()=>Promise<void>}>} Existing static server and frozen build evidence for this one functional run.
 * @throws {Error} Real build,source snapshot or server failure.
 */
export async function startTemporalQualityTestServer(repo,config){
 const project=await readProjectConfig(config.projectConfiguration),output=resolve(repo,config.outputRoot,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});await mkdir(resolve(output,'sourceStore'));
 const built=await build({absWorkingDir:repo,entryPoints:{'temporalQuality/sceneWorker':'tests/browser/temporalQuality/sceneWorker.ts','temporalQuality/resourceWorker':'src/resource/resourceWorker.ts','temporalResolve/worker':'tests/browser/temporalResolve/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];
 for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runTemporalQualityAcceptance.mjs','tools/temporalQualitySupport.mjs','tools/temporalQualityConfig.json','tools/temporalUnrealQualityConfig.json','tests/browser/temporalQuality/index.html','tests/browser/temporalQuality/fixtures/diagonal.gltf','tests/browser/temporalQuality/fixtures/front.gltf','tests/browser/gltfAsset/fixtures/Box.gltf','package-lock.json']){const bytes=await readFile(resolve(repo,path)),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(output,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}
 await writeFile(resolve(output,'buildMetadata.json'),await readFile(project.build.metadataPath));await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');await writeFile(resolve(output,'configuration.json'),JSON.stringify(config,null,2)+'\n');
 const host=await startServer('127.0.0.1',0,project.build.outputDirectory);return {output,origin:host.url+'/tests/browser/temporalQuality/index.html?pipeline='+config.viewerOptions.hdrConfiguration.pipeline,browserExecutable:project.tests.browserExecutable,/** Close only this run's own finite server. */close:async()=>{await closeServer(host.server);}};
}

/** Wait outside measurement windows for actual native requested/active readiness,retaining the final failed state.
 * @param {import('playwright-core').Worker} worker Already-running real Scene Worker;CDP is only a finite functional probe.
 * @param {number} timeoutMs Original bounded readiness budget.
 * @param {string[]} errors Host-captured actual browser/native failures.
 * @returns {Promise<{hdr:{status:string},antiAliasing:{status:string},models:{status:string}[],errors:string[]}>} Actual state of the native owners.
 * @throws {Error} Native/fatal error or bounded readiness timeout,with the last actual state attached.
 */
export async function waitTemporalReady(worker,timeoutMs,errors){const deadline=Date.now()+timeoutMs;let snapshot;while(Date.now()<deadline){snapshot=await worker.evaluate(async()=>{const module=await import('/testAssets/temporalQuality/sceneWorker.js');return module.getTemporalQualityState();});if(errors.length||snapshot.errors.length||snapshot.hdr?.status==='failed'||snapshot.antiAliasing?.status==='failed')throw Object.assign(new Error('Actual quality scene failed: '+JSON.stringify({snapshot,errors})),{snapshot});if(snapshot.models.length>0&&snapshot.models.every(model=>model.status==='ready')&&snapshot.hdr?.status==='ready'&&['disabled','ready'].includes(snapshot.antiAliasing?.status))return snapshot;await delay(25);}throw Object.assign(new Error('Actual quality scene did not converge within the original timeout.'),{snapshot});}
