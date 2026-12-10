import {build} from 'esbuild';
import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {batches,rays,observer,phaseCases,bsmDiagnostics,cloudOptions} from '../../tests/fixtures/cloudRadiance/scenarios.mjs';
import {atlas,atlasInputs,packRays,packBSM,pcfInputs,packPCF,packPhases,packRootControls,svsInputs,packSVS} from '../../tests/fixtures/cloudRadiance/inputs.mjs';
const config=JSON.parse(await readFile(process.argv[2],'utf8'));await mkdir(path.join(config.stage,'assets'),{recursive:true});
const result=await build({entryPoints:{sceneWorker:'tests/browser/cloudRadiance/sceneWorker.mjs'},outdir:config.stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,legalComments:'eof'});
const sources=[];for(const file of [...Object.keys(result.metafile.inputs),...Object.keys(result.metafile.outputs)]){if(file.includes('cloudForkReference/reference/'))throw new Error('Original oracle code entered candidate graph: '+file);const bytes=await readFile(file);sources.push({path:file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
for(const [source,destination] of [['clouds/local_weather.png','local_weather.png'],['clouds/turbulence.png','turbulence.png'],['clouds/shape.bin','shape.bin'],['clouds/shape_detail.bin','shape_detail.bin'],['core/stbn.bin','stbn.bin']])await copyFile('artifacts/migration/cloudForkReference/assets/'+source,path.join(config.stage,'assets',destination));
const acceptedPath='artifacts/migration/cloudSceneIntegration/native/2026-11-12T08-56-38-983Z/raw.json',acceptedBytes=await readFile(acceptedPath),accepted=JSON.parse(acceptedBytes).result;
await writeFile(path.join(config.stage,'assets/physicalLuts.json'),JSON.stringify(accepted.lut));await writeFile('tests/fixtures/cloudRadiance/physicalSource.json',JSON.stringify({path:acceptedPath,sha256:createHash('sha256').update(acceptedBytes).digest('hex'),scope:'Actual accepted B T/MS/sky physical pixels copied to the independent TSL device;candidate re-creates and compares real accepted producer output.'},null,2));
await writeFile('tests/fixtures/cloudRadiance/baselineWorld.json',JSON.stringify(accepted.worlds));
const directions=[...new Map(batches.flatMap(batch=>[batch.sun.direction,batch.moon.direction]).map(direction=>[direction.join(','),direction])).values()],maps=directions.map(direction=>({direction,input:atlasInputs(direction)})),frozen={observer,rays,batches,phaseCases,bsmDiagnostics,atlas,pcf:pcfInputs(),svs:svsInputs(),maps,packed:{rays:Array.from(packRays()),phases:Array.from(packPhases(phaseCases)),pcf:Array.from(packPCF(pcfInputs())),root:Array.from(packRootControls()),svs:Array.from(packSVS(svsInputs())),bsmDiagnostics:Array.from(packBSM(bsmDiagnostics))},cloudInputs:batches.map(batch=>cloudOptions(batch))};
for(const map of maps)for(const value of packBSM(map.input.values))if(!Number.isFinite(value))throw new Error('Nonfinite frozen BSM input.');
await writeFile('tests/fixtures/cloudRadiance/frozenInputs.json',JSON.stringify(frozen));
const html='<!doctype html><meta charset="utf-8"><title>C1 cloud numerical inputs</title><body></body>';await writeFile('tests/browser/cloudRadiance/index.html',html);
await writeFile('artifacts/migration/cloudRadiance/candidateBuild.json',JSON.stringify({sources,metafile:result.metafile},null,2));console.log(JSON.stringify({status:'built',inputs:sources.length,rays:rays.length,batches:batches.length,atlasRayCount:maps.length*768}));
