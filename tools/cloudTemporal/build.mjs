import {build} from 'esbuild';
import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {copyCloudAssets} from '../build.mjs';

/** Build the new real component fixture and all three isolated ordinary entries without touching dist.
 * @param {string} configPath Owned stage/artifact configuration.
 * @returns {Promise<void>} Writes exact current/frozen input identities and complete emitted graphs.
 * @throws {Error} Missing frozen source,identity mismatch,dependency leakage or build failure.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),baselinePath=config.artifacts+'/baseline/manifest.json',baseline=JSON.parse(await readFile(baselinePath,'utf8')),frozen=[],compiledInputs=[];await mkdir(config.stage,{recursive:true});await mkdir(config.artifacts+'/compiledSourceStore',{recursive:true});let currentGraph='component';
 const capturePlugin={name:'capture-exact-render-compiler-inputs',setup(plugin){
  /** Retain the exact bytes supplied to each graph's compiler,not a later read of an edited path. */
  plugin.onLoad({filter:/\.(ts|js|mjs|wgsl|json)$/,namespace:'file'},async args=>{const bytes=await readFile(args.path),sha256=_sha(bytes),archive=config.artifacts+'/compiledSourceStore/'+sha256;try{await writeFile(archive,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}compiledInputs.push({graph:currentGraph,path:path.relative(process.cwd(),args.path).replaceAll('\\','/'),archive,sha256,bytes:bytes.length});const extension=path.extname(args.path);return {contents:bytes.toString('utf8'),loader:extension==='.ts'?'ts':extension==='.wgsl'?'text':extension==='.json'?'json':'js'};});
 }};
 /** Resolve only the two explicit immutable reference entry aliases. */
 const plugin={name:'cloud-temporal-pre-edit-reference',setup(plugin){
  plugin.onResolve({filter:/^cloud-frozen-view-pass$/},()=>({path:'src/render/features/volume/clouds/CloudViewPass.ts',namespace:'cloudFrozenPass'}));
  plugin.onResolve({filter:/^cloud-frozen-view-wgsl$/},()=>({path:'src/render/features/volume/clouds/shaders/cloudView.wgsl',namespace:'cloudFrozenWgsl'}));
  plugin.onResolve({filter:/cloudView\.wgsl$/,namespace:'cloudFrozenPass'},()=>({path:'src/render/features/volume/clouds/shaders/cloudView.wgsl',namespace:'cloudFrozenWgsl'}));
  /** Feed exact pre-edit bytes into the reference class;other dependencies keep their real original locations. */
  plugin.onLoad({filter:/.*/,namespace:'cloudFrozenPass'},async args=>{const entry=baseline.rows.find(row=>row.path===args.path),archive=config.artifacts+'/baseline/sourceStore/'+entry.sha256,bytes=await readFile(archive);if(_sha(bytes)!==entry.sha256)throw new Error('Frozen reference SHA mismatch: '+args.path);frozen.push({path:args.path,archive,sha256:entry.sha256});return {contents:bytes.toString('utf8'),loader:'ts',resolveDir:path.resolve('src/render/features/volume/clouds')};});
  plugin.onLoad({filter:/.*/,namespace:'cloudFrozenWgsl'},async args=>{const entry=baseline.rows.find(row=>row.path===args.path),archive=config.artifacts+'/baseline/sourceStore/'+entry.sha256,bytes=await readFile(archive);if(_sha(bytes)!==entry.sha256)throw new Error('Frozen WGSL SHA mismatch');frozen.push({path:args.path,archive,sha256:entry.sha256});return {contents:bytes.toString('utf8'),loader:'text'};});
 }};
 const component=await build({entryPoints:{sceneWorker:'tests/browser/cloudTemporal/sceneWorker.mjs'},outdir:config.stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},sourcemap:true,metafile:true,legalComments:'eof',plugins:[plugin,capturePlugin]});currentGraph='ordinary';
 const ordinary=await build({entryPoints:{mapzeta:'src/index.ts','workers/sceneWorker':'src/render/sceneWorker.ts','workers/resourceWorker':'src/resource/resourceWorker.ts'},outdir:config.stage+'/ordinary',bundle:true,splitting:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},chunkNames:'chunks/[name]-[hash]',sourcemap:true,metafile:true,legalComments:'eof',plugins:[capturePlugin]}),graphs=_graphs(ordinary.metafile),assets=await copyCloudAssets(config.stage);
 for(const asset of assets){const name=path.basename(asset.path),destination=config.stage+'/assets/'+name;await copyFile(asset.path,destination);}
 const physicalSource='artifacts/migration/cloudSceneIntegration/native/2026-11-12T08-56-38-983Z/raw.json',accepted=JSON.parse(await readFile(physicalSource,'utf8')).result;await writeFile(config.stage+'/assets/physicalLuts.json',JSON.stringify(accepted.lut));
 const allFiles=new Set([configPath,baselinePath,physicalSource,'package-lock.json','tools/build.mjs','tools/projectTools.mjs','tools/cloudTemporal/build.mjs','tests/browser/cloudTemporal/index.html',...assets.map(asset=>asset.path),...assets.map(asset=>config.stage+'/assets/'+path.basename(asset.path)),config.stage+'/assets/physicalLuts.json',...frozen.map(item=>item.archive),...compiledInputs.map(item=>item.archive)]);
 for(const result of [component,ordinary])for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs)])if(!file.startsWith('cloudFrozen'))allFiles.add(file);
 const sources=[];for(const file of allFiles){const bytes=await readFile(file);sources.push({path:file,bytes:bytes.length,sha256:_sha(bytes)});}
 const cloudChanges=[];for(const source of sources.filter(source=>source.path.startsWith('src/'))){const before=baseline.rows.find(row=>row.path===source.path);if(before&&before.sha256!==source.sha256)cloudChanges.push({path:source.path,before:before.sha256,after:source.sha256});}
 await writeFile(config.artifacts+'/build.json',JSON.stringify({createdAt:new Date().toISOString(),configPath,graphs,sources,frozen,compiledInputs,component:component.metafile,ordinary:ordinary.metafile,assets,changedInputs:cloudChanges,scope:config.scope},null,2)+'\n');console.log(JSON.stringify({componentInputs:Object.keys(component.metafile.inputs).length,graphs:graphs.map(graph=>({entry:graph.entry,inputs:graph.inputs.length})),sources:sources.length,frozen,changedInputs:cloudChanges}));
}
/** @private Verify full emitted-chunk dependency closures for all real ordinary entries.
 * @param {{outputs:Record<string,{entryPoint?:string,inputs:object,imports:object[]}>}} metafile Actual esbuild metadata.
 * @returns {object[]} Per-entry source closure.
 * @throws {Error} A main/Worker or fixture/reference dependency crosses its owner boundary.
 */
function _graphs(metafile){const graphs=[];for(const [output,description] of Object.entries(metafile.outputs))if(description.entryPoint){const inputs=new Set(),pending=[output],seen=new Set();while(pending.length){const file=pending.pop();if(seen.has(file))continue;seen.add(file);const item=metafile.outputs[file];for(const input of Object.keys(item.inputs))inputs.add(input);for(const imported of item.imports)if(!imported.external)pending.push(imported.path);}for(const input of inputs){if(input.includes('cloudForkReference/reference/')||input.startsWith('tests/'))throw new Error('Fixture/reference entered ordinary graph: '+input);if(description.entryPoint==='src/index.ts'&&(input.startsWith('src/render/')||input.startsWith('src/resource/')))throw new Error('Main imported execution owner: '+input);if(description.entryPoint!=='src/index.ts'&&(input.startsWith('src/main/')||input.startsWith('widgets/')))throw new Error('Worker imported main: '+input);}graphs.push({entry:description.entryPoint,output,inputs:[...inputs].sort()});}return graphs;}
/** @private Hash exact build/reference bytes. @param {Uint8Array} bytes Actual file bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
try{await main(process.argv[2]??'tools/cloudTemporal/config.json');}catch(error){console.error(error);process.exitCode=1;}
