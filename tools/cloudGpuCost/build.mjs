import {build} from 'esbuild';
import {readFile,writeFile,mkdir,readdir,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {copyCloudAssets} from '../build.mjs';

/** Build three isolated ordinary entries and retain complete input/output identities.
 * @param {string} configPath Frozen JSON containing stage/artifact paths.
 * @returns {Promise<void>} Writes the isolated bundles and their manifest.
 * @throws {Error} Build, boundary, asset-identity or filesystem failures.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8'));await mkdir(config.stage,{recursive:true});await mkdir(config.artifacts,{recursive:true});
 const baseline=[];for(const root of ['src','packages/cesiumCore','widgets/Source','dist'])await _inventory(root,baseline);
 const result=await build({entryPoints:{mapzeta:'src/index.ts','workers/sceneWorker':'src/render/sceneWorker.ts','workers/resourceWorker':'src/resource/resourceWorker.ts'},outdir:config.stage,bundle:true,splitting:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},chunkNames:'chunks/[name]-[hash]',sourcemap:true,metafile:true,legalComments:'eof',plugins:[{name:'cloud-gpu-cost-only-scene-observer',setup(plugin){
  /** Prepend one test-only observer to the real Scene entry without editing its source. */
  plugin.onLoad({filter:/src[\\/]render[\\/]sceneWorker\.ts$/},async args=>({contents:'import '+JSON.stringify(path.resolve('tests/browser/cloudGpuCost/probe.mjs').replaceAll('\\','/'))+';\n'+await readFile(args.path,'utf8'),loader:'ts'}));
 }}]});
 const graphs=[];
 for(const [output,description] of Object.entries(result.metafile.outputs))if(description.entryPoint!==undefined){
  const inputs=new Set(),pending=[output],seen=new Set();
  // Follow emitted shared chunks, so a clean entry file cannot hide a cross-boundary dependency.
  while(pending.length){const file=pending.pop();if(seen.has(file))continue;seen.add(file);const item=result.metafile.outputs[file];for(const source of Object.keys(item.inputs))inputs.add(source);for(const imported of item.imports)if(!imported.external)pending.push(imported.path);}
  for(const input of inputs){if(input.includes('three-geospatial')||input.includes('node_modules/three/')||input.includes('cloudForkReference/reference/'))throw new Error('Reference entered ordinary graph: '+input);if(description.entryPoint==='src/index.ts'&&(input.startsWith('src/render/')||input.startsWith('src/resource/')))throw new Error('Main imported Worker execution: '+input);if(description.entryPoint!=='src/index.ts'&&(input.startsWith('src/main/')||input.startsWith('widgets/')))throw new Error('Worker imported main: '+input);}
  graphs.push({entry:description.entryPoint,output,inputs:[...inputs].sort()});
 }
 const assets=await copyCloudAssets(config.stage),sources=[];
 for(const file of new Set([...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs),...assets.map(asset=>asset.path),'tools/build.mjs','tools/projectTools.mjs','tools/cloudGpuCost/build.mjs',configPath,'package-lock.json'])){const bytes=await readFile(file);sources.push({path:file,bytes:bytes.length,sha256:_sha(bytes)});}
 await writeFile(config.artifacts+'/build.json',JSON.stringify({createdAt:new Date().toISOString(),node:process.version,graphs,sources,assets,baseline,metafile:result.metafile},null,2)+'\n');
 console.log(JSON.stringify({graphs:graphs.map(graph=>({entry:graph.entry,inputs:graph.inputs.length})),sourceCount:sources.length,baselineCount:baseline.length}));
}
/** @private Hash actual bytes for build/source identity. @param {Uint8Array} bytes Source bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Inventory only explicitly protected project roots; never write or remove their files.
 * @param {string} folder Known project root/descendant.
 * @param {Array<{path:string,bytes:number,sha256:string}>} rows Output identity ledger.
 * @returns {Promise<void>} Appends actual file identities. @throws {Error} Filesystem errors.
 */
async function _inventory(folder,rows){for(const entry of await readdir(folder,{withFileTypes:true})){if(entry.name==='node_modules')continue;const file=folder+'/'+entry.name;if(entry.isDirectory())await _inventory(file,rows);else{const bytes=await readFile(file);rows.push({path:file,bytes:(await stat(file)).size,sha256:_sha(bytes)});}}}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve('tools/cloudGpuCost/build.mjs')){try{await main(process.argv[2]??'tools/cloudGpuCost/config.json');}catch(error){console.error(error);process.exitCode=1;}}
