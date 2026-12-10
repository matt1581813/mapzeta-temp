import {build} from 'esbuild';
import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fixture,light,poses,cloudOptions,frozenCases} from '../../tests/fixtures/cloudPass/scenarios.mjs';
const configPath=process.argv[2],config=JSON.parse(await readFile(configPath,'utf8'));await mkdir(path.join(config.stage,'assets'),{recursive:true});
const result=await build({entryPoints:{sceneWorker:'tests/browser/cloudPass/sceneWorker.mjs'},outdir:config.stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,legalComments:'eof'}),sources=[];
for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs)]){if(file.includes('cloudForkReference/reference/'))throw new Error('Original reference entered C2 candidate GPU graph.');const bytes=await readFile(file);sources.push({path:file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
for(const [source,destination] of [['clouds/local_weather.png','local_weather.png'],['clouds/turbulence.png','turbulence.png'],['clouds/shape.bin','shape.bin'],['clouds/shape_detail.bin','shape_detail.bin'],['core/stbn.bin','stbn.bin']])await copyFile('artifacts/migration/cloudForkReference/assets/'+source,path.join(config.stage,'assets',destination));
const actualB=JSON.parse(await readFile('artifacts/migration/cloudSceneIntegration/native/2026-11-12T08-56-38-983Z/raw.json','utf8')).result;await writeFile(path.join(config.stage,'assets/physicalLuts.json'),JSON.stringify(actualB.lut));
await writeFile('tests/fixtures/cloudPass/frozenInputs.json',JSON.stringify({fixture,light,poses,cloudOptions,frozenCases,shadow:config.shadow,geoShadowRangeECMeters:40000000,orthographicFarECMeters:1025,scope:config.scope},null,2));
await writeFile('tests/browser/cloudPass/index.html','<!doctype html><meta charset="utf-8"><title>C2 component acceptance</title><style>body{margin:0;background:#111;color:#eee;font:14px sans-serif}canvas{width:512px;height:512px;image-rendering:pixelated}</style><p>C2 small component diagnostic;not ordinary Viewer.</p>');
await writeFile('artifacts/migration/cloudPass/build.json',JSON.stringify({sources,metafile:result.metafile},null,2));console.log(JSON.stringify({status:'built',inputs:sources.length,cases:frozenCases.length}));
