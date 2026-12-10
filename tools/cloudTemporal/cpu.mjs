import {build} from 'esbuild';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {createHash} from 'node:crypto';

/** Bundle and execute affected real production CPU tests into this task's new artifact roots.
 * @param {string} configPath Owned test configuration.
 * @returns {Promise<void>} Saves exact test commands,build graph,stdout/stderr and exit status.
 * @throws {Error} Actual build/test failure;failure evidence stays retained.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=config.artifacts+'/cpu/'+id;await mkdir(directory+'/sourceStore',{recursive:true});
 // The first successful run predates source capture. Its executed bundles are still untouched in stage;retain them before regeneration.
 const first=config.artifacts+'/cpu/2026-11-13T04-24-14-210Z',firstResult=JSON.parse(await readFile(first+'/results.json','utf8')),firstRows=[];await mkdir(first+'/executedBundles',{recursive:true});for(const output of firstResult.outputs){const bytes=await readFile(output),archive=first+'/executedBundles/'+path.basename(output);try{await writeFile(archive,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}firstRows.push({path:output,archive,sha256:_sha(await readFile(archive))});}await writeFile(first+'/bundleCapture.json',JSON.stringify({note:'Executed first-run outputs retained before the first CPU rebuild. Original per-input read-time SHA was not captured by that first tool version;do not present it as a complete source snapshot.',outputs:firstRows},null,2)+'\n');
 const entries=['tests/render/volume/cloudTemporal/CloudViewPass.test.mjs','tests/render/volume/cloudTemporal/FixtureSurface.test.mjs','tests/render/volume/cloudPass/CloudEnvironment.test.mjs','tests/render/volume/cloudPass/CloudShadowCoordinates.test.mjs','tests/render/volume/cloudScene/CloudFrameCoordinates.test.mjs','tests/render/volume/cloudRadiance/CloudRadianceParameters.test.mjs','tests/render/volume/cloudRadiance/FrontWeightAnalysis.test.mjs'],captured=[];
 const capturePlugin={name:'capture-actual-cpu-compiler-input',setup(plugin){
  /** Archive the exact bytes returned to esbuild,including concurrently maintained dependencies. */
  plugin.onLoad({filter:/\.(ts|js|mjs|wgsl|json)$/,namespace:'file'},async args=>{const bytes=await readFile(args.path),sha256=_sha(bytes),archive=directory+'/sourceStore/'+sha256;try{await writeFile(archive,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}captured.push({path:path.relative(process.cwd(),args.path).replaceAll('\\','/'),archive,bytes:bytes.length,sha256});const extension=path.extname(args.path),loader=extension==='.ts'?'ts':extension==='.wgsl'?'text':extension==='.json'?'json':'js';return {contents:bytes.toString('utf8'),loader};});
 }};
 const result=await build({entryPoints:entries,outdir:config.stage+'/cpu',outbase:'tests/render/volume',bundle:true,format:'esm',platform:'node',target:'node24',loader:{'.wgsl':'text'},alias:{three:path.join(config.dependencies,'three'),'tiny-invariant':path.join(config.dependencies,'tiny-invariant/dist/tiny-invariant.esm.js'),'@takram/three-geospatial':path.resolve('tests/browser/cloudWgslFoundation/referenceCore.mjs'),'@petamoriken/float16':path.join(config.dependencies,'@petamoriken/float16/src/index.mjs')},metafile:true,plugins:[capturePlugin]});await writeFile(directory+'/metafile.json',JSON.stringify(result.metafile,null,2)+'\n');const outputs=Object.entries(result.metafile.outputs).filter(([,item])=>item.entryPoint).map(([file])=>file),executed=[];
 for(const output of outputs){const bytes=await readFile(output),archive=directory+'/bundles/'+path.relative(config.stage+'/cpu',output);await mkdir(path.dirname(archive),{recursive:true});await writeFile(archive,bytes,{flag:'wx'});executed.push({path:output,archive,sha256:_sha(bytes),bytes:bytes.length});}
 await writeFile(directory+'/inputs.json',JSON.stringify({inputs:captured,outputs:executed},null,2)+'\n');const args=['--max-old-space-size=2048','--test','--test-isolation=none','--test-concurrency=1',...executed.map(output=>output.archive)],test=spawnSync(process.execPath,args,{encoding:'utf8',windowsHide:true});await writeFile(directory+'/results.log',test.stdout+test.stderr);await writeFile(directory+'/results.json',JSON.stringify({status:test.status===0?'passed':'failed',command:[process.execPath,...args],exitCode:test.status,entries,outputs:executed.map(output=>output.archive),inputManifest:directory+'/inputs.json'},null,2)+'\n');console.log(test.stdout);console.error(test.stderr);console.log(directory);if(test.status!==0)throw new Error('Affected cloud temporal CPU tests failed');
}
/** @private Hash exact compiler input/executed output bytes. @param {Uint8Array} bytes Actual bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
try{await main(process.argv[2]??'tools/cloudTemporal/config.json');}catch(error){console.error(error);process.exitCode=1;}
