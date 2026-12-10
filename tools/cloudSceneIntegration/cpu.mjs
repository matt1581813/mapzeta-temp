import {build} from 'esbuild';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
/** Isolated affected CPU tests with explicit configuration and unique evidence. */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),stage=path.join(config.stage,'cpu'),runId=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=path.join('artifacts/migration/cloudSceneIntegration/cpu',runId);await mkdir(stage,{recursive:true});await mkdir(directory,{recursive:true});
 const buildResult=await build({entryPoints:['tests/render/volume/cloudScene/CloudFrameCoordinates.test.mjs'],outdir:stage,bundle:true,platform:'node',format:'esm',metafile:true,target:'node24'}),sources=[];
 for(const file of [...Object.keys(buildResult.metafile.inputs),...Object.keys(buildResult.metafile.outputs),configPath]){const bytes=await readFile(file);sources.push({path:file,sha256:createHash('sha256').update(bytes).digest('hex')});}
 await writeFile(path.join(directory,'sources.json'),JSON.stringify({sources,metafile:buildResult.metafile},null,2));
 const result=spawnSync(process.execPath,['--max-old-space-size=2048','--test','--test-concurrency=1',path.join(stage,'CloudFrameCoordinates.test.js')],{encoding:'utf8',windowsHide:true});
 await writeFile(path.join(directory,'results.log'),result.stdout+result.stderr);console.log(result.stdout);console.log(directory);if(result.status!==0)throw new Error('Cloud coordinate CPU gate failed.');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(process.argv[2]);
