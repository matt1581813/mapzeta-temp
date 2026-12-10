import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';

/** Build the real fixed TSL oracle and retain its complete input/output identities before native testing.
 * @param {string} configPath Explicit build/runtime/threshold configuration.
 * @returns {Promise<void>} Isolated oracle bundle and asset copies;no renderer/device/browser is started.
 * @throws {Error} Actual import/build/hash failure.
 */
export async function main(configPath){
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),config=JSON.parse(await readFile(configPath,'utf8')),stage=path.resolve(root,config.stage);
 await mkdir(stage,{recursive:true});
 const oldRuntime=JSON.parse(await readFile(path.join(root,'tools/cloudForkReference/runtimeConfig.json'),'utf8'));
 for(const barrel of oldRuntime.barrels){const filename=barrel.file==='core.mjs'?'referenceCore.mjs':barrel.file==='coreWebgpu.mjs'?'referenceGpu.mjs':barrel.file==='atmosphereWebgpu.mjs'?'referenceAtmosphere.mjs':'referenceCelestial.mjs';let content='// Resolution only;all implementations are the accepted immutable reference.\n';for(const source of barrel.sources)content+=`export * from '../../../artifacts/migration/cloudForkReference/reference/${source}';\n`;if(barrel.file==='coreWebgpu.mjs')content+="export * from '../../fixtures/cloudWgslFoundation/referenceDependencies/packages/core/src/webgpu/STBNTextureNode.ts.source';\n";await writeFile(path.join(root,'tests/browser/cloudWgslFoundation',filename),content);}
 const dep=config.dependencies,alias={
  '@takram/three-geospatial/webgpu':path.join(root,'tests/browser/cloudWgslFoundation/referenceGpu.mjs'),
  '@takram/three-geospatial':path.join(root,'tests/browser/cloudWgslFoundation/referenceCore.mjs'),
  '@takram/three-atmosphere/webgpu':path.join(root,'tests/browser/cloudWgslFoundation/referenceAtmosphere.mjs'),
  '@takram/three-atmosphere':path.join(root,'tests/browser/cloudWgslFoundation/referenceCelestial.mjs'),
  'three/tsl':path.join(dep,'three/build/three.tsl.js'),'three/webgpu':path.join(dep,'three/build/three.webgpu.js'),'three':path.join(dep,'three'),
  'tiny-invariant':path.join(dep,'tiny-invariant/dist/tiny-invariant.esm.js'),'@petamoriken/float16':path.join(dep,'@petamoriken/float16/src/index.mjs')
 };
 const result=await build({absWorkingDir:root,entryPoints:{referenceWorker:'tests/browser/cloudWgslFoundation/referenceWorker.mjs'},outdir:stage,bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,alias,legalComments:'eof',loader:{'.source':'ts'},resolveExtensions:['.ts.source','.tsx','.ts','.jsx','.js','.mjs','.json']});
 await mkdir(path.join(stage,'assets'),{recursive:true});for(const file of ['local_weather.png','turbulence.png','shape.bin','shape_detail.bin'])await copyFile(path.join(root,'artifacts/migration/cloudForkReference/assets/clouds',file),path.join(stage,'assets',file));await copyFile(path.join(root,'artifacts/migration/cloudForkReference/assets/core/stbn.bin'),path.join(stage,'assets/stbn.bin'));
 const sources=[];for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs),path.relative(root,configPath)]){const bytes=await readFile(path.resolve(root,file));sources.push({path:file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
 await writeFile(path.join(root,'artifacts/migration/cloudWgslFoundation/referenceBuild.json'),JSON.stringify({builtAt:new Date().toISOString(),sources,metafile:result.metafile,thresholds:config.thresholds,scope:'Actual fixed TSL source bundled;not yet native compiled or executed.'},null,2)+'\n');
 console.log(JSON.stringify({status:'built',inputs:Object.keys(result.metafile.inputs).length,output:path.join(stage,'referenceWorker.js')}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(path.resolve(process.argv[2]));
