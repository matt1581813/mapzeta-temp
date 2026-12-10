import {build} from 'esbuild';
import {readFile,mkdir,writeFile,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {worldCases,skyPoints,airPoints,zeroMediumParameters,planetControls} from '../../tests/fixtures/cloudSceneInputs/scenarios.mjs';
const config=JSON.parse(await readFile('tools/cloudSceneIntegration/config.json','utf8')),stage=config.stage;
await mkdir(path.join(stage,'assets'),{recursive:true});
const result=await build({entryPoints:{sceneWorker:'tests/browser/cloudSceneInputs/sceneWorker.mjs'},outdir:stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,legalComments:'eof'});
const assets=[['clouds/local_weather.png','local_weather.png'],['clouds/turbulence.png','turbulence.png'],['clouds/shape.bin','shape.bin'],['clouds/shape_detail.bin','shape_detail.bin'],['core/stbn.bin','stbn.bin']];
for(const [source,destination] of assets)await copyFile('artifacts/migration/cloudForkReference/assets/'+source,path.join(stage,'assets',destination));
const html='<!doctype html><meta charset="utf-8"><title>Cloud physical inputs</title><body></body>';
await writeFile('tests/browser/cloudSceneInputs/index.html',html);await writeFile(path.join(stage,'index.html'),html);
await writeFile('tests/fixtures/cloudSceneInputs/frozenInputs.json',JSON.stringify({radius:6360000,world:worldCases(6360000),controls:planetControls(6360000),sky:skyPoints,air:airPoints,zeroMediumParameters,producer:{width:32,height:16,heightMapping:'(row/15)^2*atmosphereHeight',theta:16,phi:32,pathSteps:48,binWeight:'exact cosine solid-angle integral'},airSteps:64},null,2)+'\n');
const sources=[];for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs)]){const bytes=await readFile(file);sources.push({path:file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
await writeFile('artifacts/migration/cloudSceneIntegration/build.json',JSON.stringify({sources,metafile:result.metafile},null,2)+'\n');console.log(JSON.stringify({status:'built',inputs:sources.length,stage}));
