import {build} from 'esbuild';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
const config=JSON.parse(await readFile(process.argv[2],'utf8')),stage=path.join(config.stage,'cpu'),run=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=path.join('artifacts/migration/cloudRadiance/cpu',run);await mkdir(stage,{recursive:true});await mkdir(directory,{recursive:true});
const entries=['CloudRadianceParameters','FrontWeightAnalysis'];const result=await build({entryPoints:entries.map(name=>'tests/render/volume/cloudRadiance/'+name+'.test.mjs'),outdir:stage,bundle:true,platform:'node',format:'esm',target:'node24',loader:{'.wgsl':'text'},alias:{three:path.join(config.dependencies,'three')},metafile:true});await writeFile(path.join(directory,'metafile.json'),JSON.stringify(result.metafile,null,2));
const test=spawnSync(process.execPath,['--max-old-space-size=2048','--test','--test-concurrency=1',...entries.map(name=>path.join(stage,name+'.test.js'))],{encoding:'utf8',windowsHide:true});await writeFile(path.join(directory,'results.log'),test.stdout+test.stderr);console.log(test.stdout);console.log(directory);if(test.status!==0)throw new Error('C1 affected CPU gate failed.');
