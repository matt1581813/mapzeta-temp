import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';

/** Recover overwritten failed-run bundles only when deterministic reconstruction matches the exact recorded execution SHA.
 * @param {string} configPath Current explicit dependency/build configuration;the original configuration hash must match each failed run.
 * @returns {Promise<void>} Preserved verified bundles and clearly labelled recovery facts;never edits original results or invents a matching identity.
 * @throws {Error} File/build failures;hash mismatches are reported as unrecovered evidence gaps.
 */
export async function main(configPath){
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),configBytes=await readFile(configPath),config=JSON.parse(configBytes),dep=config.dependencies;
 let scenarios=await readFile(path.join(root,'tests/fixtures/cloudWgslFoundation/scenarios.mjs'),'utf8');
 scenarios=scenarios.replace('Bounded query count;320 exercises STBN x repeat and diverse planet-space optical paths.','Bounded query count;160 exercises STBN x repeat.').replace('createScenarios(count=320)','createScenarios(count=160)');
 const begin=scenarios.indexOf('  const h=heights['),end=scenarios.indexOf('  const mip=',begin);
 scenarios=scenarios.slice(0,begin)+"  const h=heights[i%heights.length],axis=i%6,p=[0,0,0];p[Math.floor(axis/2)]=(axis%2?-1:1)*(radius+h);p[(Math.floor(axis/2)+1)%3]=31.25;\n  const direction=[-Math.sign(p[0]||1),.1,.2],length=Math.hypot(...direction);for(let a=0;a<3;a++)direction[a]/=length;\n"+scenarios.slice(end);
 const currentReference=await readFile(path.join(root,'tests/browser/cloudWgslFoundation/referenceWorker.mjs'),'utf8');
 let oldRunner=await readFile(path.join(root,'tools/cloudWgslFoundation/runFoundation.mjs'),'utf8');
 oldRunner=oldRunner.replace(',originalNonzero={weather:0,extinction:0,optical:0},appendedNonzero={weather:0,extinction:0,optical:0}','');
 oldRunner=oldRunner.replace('   const subset=i<160?originalNonzero:appendedNonzero;\n','').replace('{nonzero.weather++;subset.weather++;}','nonzero.weather++;').replace('{nonzero.extinction++;subset.extinction++;}','nonzero.extinction++;').replace('{nonzero.optical++;subset.optical++;}','nonzero.optical++;').replace(',originalNonzero,appendedNonzero','');
 const alias={'@takram/three-geospatial/webgpu':path.join(root,'tests/browser/cloudWgslFoundation/referenceGpu.mjs'),'@takram/three-geospatial':path.join(root,'tests/browser/cloudWgslFoundation/referenceCore.mjs'),'@takram/three-atmosphere/webgpu':path.join(root,'tests/browser/cloudWgslFoundation/referenceAtmosphere.mjs'),'@takram/three-atmosphere':path.join(root,'tests/browser/cloudWgslFoundation/referenceCelestial.mjs'),'three/tsl':path.join(dep,'three/build/three.tsl.js'),'three/webgpu':path.join(dep,'three/build/three.webgpu.js'),'three':path.join(dep,'three'),'tiny-invariant':path.join(dep,'tiny-invariant/dist/tiny-invariant.esm.js'),'@petamoriken/float16':path.join(dep,'@petamoriken/float16/src/index.mjs')};
 for(const [runId,first]of [['2026-11-12T06-34-18-043Z',true],['2026-11-12T06-35-55-064Z',false]]){
  const run=path.join(root,'artifacts/migration/cloudWgslFoundation/native',runId),report=JSON.parse(await readFile(path.join(run,'results.json'),'utf8')),destination=path.join(run,'recoveredSources');await mkdir(destination,{recursive:true});
  // A later fixture revision must never overwrite already verified failed-run
  // evidence with another attempted reconstruction.
  try{const previous=JSON.parse(await readFile(path.join(destination,'identityRecovery.json'),'utf8'));if(previous.bundles.every(row=>row.matched)&&previous.configMatched&&previous.runnerMatched){for(const row of previous.bundles)if(_sha(await readFile(path.join(destination,row.entry+'.js')))!==row.expectedSha256)throw new Error('Recovered evidence changed:'+row.entry);console.log(JSON.stringify({runId,status:'existingVerifiedEvidencePreserved'}));continue;}}catch(error){if(error.code!=='ENOENT')throw error;}
  let reference=currentReference;
  if(first){reference=reference.replace("import {Fn,storage,instanceIndex,vec2,vec3,vec4,int,float,texture,texture3D} from 'three/tsl';","import {Fn,storage,instanceIndex,vec2,vec3,vec4,int,float,texture,texture3D} from 'three/tsl';\nimport WGSLNodeBuilder from 'three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js';");reference=reference.replace(' const originalBuilder=renderer.backend.createNodeBuilder;',' const originalFrag=WGSLNodeBuilder.prototype.getFragCoord;').replace(" renderer.backend.createNodeBuilder=function(...args){const builder=originalBuilder.apply(this,args),originalFrag=builder.getFragCoord;builder.getFragCoord=function(){if(this.shaderStage==='compute')return 'vec2<f32>('+this.getBuiltin('global_invocation_id','globalId','vec3<u32>','attribute')+'.xy)';return originalFrag.call(this);};return builder;};"," WGSLNodeBuilder.prototype.getFragCoord=function(){if(this.shaderStage==='compute')return 'vec2<f32>('+this.getBuiltin('global_invocation_id','globalId','vec3<u32>','attribute')+'.xy)';return originalFrag.call(this);};").replace('renderer.backend.createNodeBuilder=originalBuilder;','WGSLNodeBuilder.prototype.getFragCoord=originalFrag;');}
  const facts={method:'Deterministic reconstruction from explicit previous source edits,accepted only after matching the original run bundle SHA;not claimed to be a pre-run snapshot.',bundles:[],configMatched:false,runnerMatched:false};
  for(const entry of ['referenceWorker','sceneWorker']){
   const result=await build({absWorkingDir:root,entryPoints:{[entry]:'tests/browser/cloudWgslFoundation/'+entry.replace('sceneWorker','sceneWorker')+'.mjs'},outdir:path.join(root,config.stage,'recovered'),write:false,bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,legalComments:'eof',...(entry==='referenceWorker'?{alias,loader:{'.source':'ts'},resolveExtensions:['.ts.source','.tsx','.ts','.jsx','.js','.mjs','.json']}:{loader:{'.wgsl':'text'}}),plugins:[{name:'explicitPriorSource',setup(builder){builder.onLoad({filter:/scenarios\.mjs$/},()=>({contents:scenarios,loader:'js'}));if(entry==='referenceWorker')builder.onLoad({filter:/referenceWorker\.mjs$/},()=>({contents:reference,loader:'js',resolveDir:path.join(root,'tests/browser/cloudWgslFoundation')}));}}]});
   const output=result.outputFiles[0],actual=_sha(output.contents),expected=report.identities.find(row=>row.path.endsWith(entry+'.js')).sha256,matched=actual===expected;
   facts.bundles.push({entry,actualSha256:actual,expectedSha256:expected,matched});if(matched)await writeFile(path.join(destination,entry+'.js'),output.contents);
  }
  facts.configMatched=_sha(configBytes)===report.identities.find(row=>row.path.endsWith('foundationConfig.json')).sha256;facts.runnerMatched=_sha(oldRunner)===report.identities.find(row=>row.path.endsWith('runFoundation.mjs')).sha256;
  if(facts.configMatched)await writeFile(path.join(destination,'foundationConfig.json'),configBytes);if(facts.runnerMatched)await writeFile(path.join(destination,'runFoundation.mjs'),oldRunner);
  await writeFile(path.join(destination,'scenarios.mjs'),scenarios);await writeFile(path.join(destination,'referenceWorker.mjs'),reference);await writeFile(path.join(destination,'identityRecovery.json'),JSON.stringify(facts,null,2)+'\n');console.log(JSON.stringify({runId,...facts}));
 }
}
/** @private @param {string|Uint8Array} bytes Exact recovered content. @returns {string} SHA256 identity. @throws On hash failure. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(path.resolve(process.argv[2]));
