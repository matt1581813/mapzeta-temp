import {build} from 'esbuild';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {copyCloudAssets} from '../build.mjs';
import {replacementRules,replaceStatement,sha256} from './variants.mjs';

/** Build four isolated ordinary entry graphs and exact native-module source manifests.
 * @param {string} configPath Owned JSON configuration containing stage/artifact paths.
 * @returns {Promise<void>} Writes bundles, source identities and exact replacement records.
 * @throws {Error} Source mismatch, entry-boundary violation or actual build/filesystem failure.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8'));await mkdir(config.stage,{recursive:true});await mkdir(config.artifacts,{recursive:true});
 const baseline=[];for(const root of ['src','packages/cesiumCore','widgets/Source','dist'])await _inventory(root,baseline);
 const variants=[],allFiles=new Set([configPath,'package-lock.json','tools/build.mjs','tools/projectTools.mjs','tools/cloudPassAblation/build.mjs','tools/cloudPassAblation/variants.mjs']);
 for(const variant of config.variants){
  const rules=replacementRules(variant),replacements=[];
  for(const file of ['src/render/features/volume/clouds/shaders/cloudView.wgsl','src/render/features/volume/clouds/shaders/cloudRadiance.wgsl']){const original=await readFile(file,'utf8');let replaced=original;for(const rule of rules.filter(rule=>rule.file===file))replaced=replaceStatement(replaced,rule);replacements.push({file,originalSha256:sha256(original),replacedSha256:sha256(replaced),rules:rules.filter(rule=>rule.file===file)});}
  const plugin={name:'isolated-cloud-pass-ablation',setup(plugin){
   /** Build-time virtual constant records variant identity without runtime branch selection. */
   plugin.onResolve({filter:/^cloud-ablation-variant$/},()=>({path:'variant',namespace:'cloudAblation'}));
   plugin.onLoad({filter:/.*/,namespace:'cloudAblation'},()=>({contents:'export const variant='+JSON.stringify(variant)+';',loader:'js'}));
   /** Only the real Scene entry receives the diagnostic observer. */
   plugin.onLoad({filter:/src[\\/]render[\\/]sceneWorker\.ts$/},async args=>({contents:'import '+JSON.stringify(path.resolve('tests/browser/cloudPassAblation/probe.mjs').replaceAll('\\','/'))+';\n'+await readFile(args.path,'utf8'),loader:'ts'}));
   /** Exact whole-statement source rewriting is restricted to the two admitted WGSL files. */
   plugin.onLoad({filter:/cloud(View|Radiance)\.wgsl$/},async args=>{let source=await readFile(args.path,'utf8');const file=path.relative(process.cwd(),args.path).replaceAll('\\','/');for(const rule of rules.filter(rule=>rule.file===file))source=replaceStatement(source,rule);return {contents:source,loader:'text'};});
  }};
  const stage=config.stage+'/'+variant,result=await build({entryPoints:{mapzeta:'src/index.ts','workers/sceneWorker':'src/render/sceneWorker.ts','workers/resourceWorker':'src/resource/resourceWorker.ts'},outdir:stage,bundle:true,splitting:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},chunkNames:'chunks/[name]-[hash]',sourcemap:true,metafile:true,legalComments:'eof',plugins:[plugin]});
  const graphs=_graphs(result.metafile),assets=await copyCloudAssets(stage),identityPath=stage+'/shaderIdentity.mjs';
  const identityBuild=await build({entryPoints:['tests/browser/cloudPassAblation/shaderIdentity.mjs'],outfile:identityPath,bundle:true,format:'esm',platform:'node',target:'es2022',loader:{'.wgsl':'text'},metafile:true,plugins:[plugin]});
  const identity=await import(pathToFileURL(path.resolve(identityPath)).href),modules=[{label:'mapzeta/cloud/view/vertex',sha256:sha256(identity.viewCode)},{label:'mapzeta/cloud/view/fragment',sha256:sha256(identity.viewCode)},{label:'mapzeta/cloud/shadow',sha256:sha256(identity.shadowCode)}];
  await writeFile(config.artifacts+'/'+variant+'Modules.json',JSON.stringify({variant,modules,replacements},null,2)+'\n');
  for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs),...Object.keys(identityBuild.metafile.inputs),identityPath,...assets.map(asset=>asset.path),config.artifacts+'/'+variant+'Modules.json'])if(!file.startsWith('cloudAblation:'))allFiles.add(file);
  variants.push({variant,stage,replacements,modules,graphs,assets,metafile:result.metafile});
 }
 const sources=[];for(const file of allFiles){const bytes=await readFile(file);sources.push({path:file,bytes:bytes.length,sha256:sha256(bytes)});}
 await writeFile(config.artifacts+'/build.json',JSON.stringify({createdAt:new Date().toISOString(),node:process.version,baseline,sources,variants},null,2)+'\n');
 console.log(JSON.stringify({variants:variants.map(item=>({variant:item.variant,graphs:item.graphs.map(graph=>({entry:graph.entry,inputs:graph.inputs.length})),modules:item.modules})),sourceCount:sources.length,protectedCount:baseline.length}));
}
/** @private Traverse emitted shared chunks to verify the unchanged execution-owner boundary.
 * @param {{outputs:Record<string,{entryPoint?:string,inputs:Record<string,unknown>,imports:Array<{path:string,external?:boolean}>}>}} metafile Actual esbuild graph.
 * @returns {Array<{entry:string,output:string,inputs:string[]}>} Complete per-entry dependency closure.
 * @throws {Error} Main/Worker or reference dependency leakage.
 */
function _graphs(metafile){const graphs=[];for(const [output,description] of Object.entries(metafile.outputs))if(description.entryPoint!==undefined){const inputs=new Set(),pending=[output],seen=new Set();while(pending.length){const file=pending.pop();if(seen.has(file))continue;seen.add(file);const item=metafile.outputs[file];for(const source of Object.keys(item.inputs))inputs.add(source);for(const imported of item.imports)if(!imported.external)pending.push(imported.path);}for(const input of inputs){if(input.includes('three-geospatial')||input.includes('node_modules/three/')||input.includes('cloudForkReference/reference/'))throw new Error('Reference entered ordinary graph: '+input);if(description.entryPoint==='src/index.ts'&&(input.startsWith('src/render/')||input.startsWith('src/resource/')))throw new Error('Main imported Worker execution: '+input);if(description.entryPoint!=='src/index.ts'&&(input.startsWith('src/main/')||input.startsWith('widgets/')))throw new Error('Worker imported main: '+input);}graphs.push({entry:description.entryPoint,output,inputs:[...inputs].sort()});}return graphs;}
/** @private Read only explicitly protected roots, preserving parallel source changes.
 * @param {string} folder Known protected project directory.
 * @param {Array<{path:string,bytes:number,sha256:string}>} rows Identity ledger.
 * @returns {Promise<void>} Appends exact current file hashes.
 * @throws {Error} Filesystem failure.
 */
async function _inventory(folder,rows){for(const entry of await readdir(folder,{withFileTypes:true})){if(entry.name==='node_modules')continue;const file=folder+'/'+entry.name;if(entry.isDirectory())await _inventory(file,rows);else{const bytes=await readFile(file);rows.push({path:file,bytes:bytes.length,sha256:sha256(bytes)});}}}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve('tools/cloudPassAblation/build.mjs')){try{await main(process.argv[2]??'tools/cloudPassAblation/config.json');}catch(error){console.error(error);process.exitCode=1;}}
