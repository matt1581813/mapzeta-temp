import {build} from 'esbuild';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
const root=process.cwd(),config=JSON.parse(await readFile(process.argv[2],'utf8')),dep=config.dependencies;await mkdir(config.stage,{recursive:true});
const aliases={
 '@takram/three-geospatial/webgpu':path.resolve('tests/browser/cloudWgslFoundation/referenceGpu.mjs'),
 '@takram/three-geospatial':path.resolve('tests/browser/cloudWgslFoundation/referenceCore.mjs'),
 '@takram/three-atmosphere/webgpu':path.resolve('tests/browser/cloudRadiance/physicalSignals.mjs'),
 '@takram/three-atmosphere':path.resolve('tests/browser/cloudWgslFoundation/referenceCelestial.mjs'),
 'three/tsl':path.join(dep,'three/build/three.tsl.js'),'three/webgpu':path.join(dep,'three/build/three.webgpu.js'),three:path.join(dep,'three'),'tiny-invariant':path.join(dep,'tiny-invariant/dist/tiny-invariant.esm.js'),'@petamoriken/float16':path.join(dep,'@petamoriken/float16/src/index.mjs')
};
const result=await build({absWorkingDir:root,entryPoints:{referenceWorker:'tests/browser/cloudRadiance/referenceWorker.mjs'},outdir:config.stage,bundle:true,format:'esm',platform:'browser',target:'es2022',alias:aliases,legalComments:'eof',metafile:true,loader:{'.source':'ts'},resolveExtensions:['.ts.source','.tsx','.ts','.jsx','.js','.mjs','.json']});
const sources=[];for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs),process.argv[2]]){const bytes=await readFile(file);sources.push({path:file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
await writeFile('artifacts/migration/cloudRadiance/referenceBuild.json',JSON.stringify({sources,metafile:result.metafile,scope:'Dependency/reference function build only;not native execution.'},null,2));console.log(JSON.stringify({status:'built',inputs:Object.keys(result.metafile.inputs).length}));
