import {build} from 'esbuild';
import {readFile,writeFile,mkdir,readdir,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import path from 'node:path';

/** Check only changed fixtures, archive exact compiler bytes and reuse existing content-addressed evidence.
 * @param {string} configPath Owned fixture refinement config.
 * @returns {Promise<void>} Focused CPU, real component bundle and revision5 closure with unchanged artifacts referenced.
 * @throws {Error} Unexpected product change, failed CPU/build, source drift or 512MiB overflow; failures retained.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),baseConfig=JSON.parse(await readFile(c.baseConfig,'utf8')),baseBytes=await readFile(c.baseClosure),base=JSON.parse(baseBytes),baseBuild=JSON.parse(await readFile(c.baseBuild,'utf8')),id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=c.artifacts+'/'+id,store=c.artifacts+'/sourceStore',known=new Map();
 for(const row of [...base.compiled,...base.rows])known.set(row.sha256,row.archive);await mkdir(store,{recursive:true});await mkdir(directory,{recursive:true});await mkdir(c.stage,{recursive:true});
 const inputs=[],outputs=[],graphs=[],commands=[],sourceChanges=[];let graph='fixture-cpu';
 /** Retain current bytes once, reusing verified historical bytes rather than duplicating them. */
 async function _archive(bytes){const sha256=_sha(bytes);let archive=known.get(sha256);if(archive){if(_sha(await readFile(archive))!==sha256)throw new Error('Existing archive corrupt: '+archive);}else{archive=store+'/'+sha256;try{await writeFile(archive,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}known.set(sha256,archive);}return {archive,sha256,bytes:bytes.length};}
 const capture={name:'fixture-repair-exact-input',setup(plugin){
  /** Return and archive the same bytes supplied to esbuild, including parallel dependency versions. */
  plugin.onLoad({filter:/\.(ts|js|mjs|wgsl|json)$/,namespace:'file'},async args=>{const bytes=await readFile(args.path),row=await _archive(bytes);inputs.push({graph,path:path.relative(process.cwd(),args.path).replaceAll('\\','/'),...row});const extension=path.extname(args.path);return {contents:bytes.toString('utf8'),loader:extension==='.ts'?'ts':extension==='.wgsl'?'text':extension==='.json'?'json':'js'};});
 }};
 const original=JSON.parse(await readFile('artifacts/migration/cloudTemporal/baseline/manifest.json','utf8')),accepted=JSON.parse(await readFile(baseConfig.artifacts+'/baseline/manifest.json','utf8'));
 const frozen={name:'fixture-repair-frozen-cloud-subtrees',setup(plugin){
  plugin.onResolve({filter:/^cloud-(accepted|original)-view$/},args=>({path:'src/render/features/volume/clouds/CloudViewPass.ts',namespace:args.path==='cloud-accepted-view'?'acceptedCloud':'originalCloud'}));
  plugin.onResolve({filter:/^cloud-frozen-geometry-wgsl$/},()=>({path:'src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl',namespace:'originalCloud'}));
  for(const namespace of ['acceptedCloud','originalCloud']){
   plugin.onResolve({filter:/^\./,namespace},args=>{const resolved=path.posix.normalize(path.posix.join(path.posix.dirname(args.importer),args.path)).replace(/\.js$/,'.ts');return resolved.startsWith('src/render/features/volume/clouds/')?{path:resolved,namespace}:{path:path.resolve(resolved),namespace:'file'};});
   plugin.onLoad({filter:/.*/,namespace},async args=>{const manifest=namespace==='acceptedCloud'?accepted:original,root=namespace==='acceptedCloud'?baseConfig.artifacts+'/baseline':'artifacts/migration/cloudTemporal/baseline',row=manifest.rows.find(row=>row.path===args.path),archive=root+'/sourceStore/'+row.sha256,bytes=await readFile(archive);if(_sha(bytes)!==row.sha256)throw new Error('Frozen oracle changed');inputs.push({graph,namespace,path:args.path,archive,sha256:row.sha256,bytes:bytes.length});return {contents:bytes.toString('utf8'),loader:args.path.endsWith('.wgsl')?'text':'ts',resolveDir:path.resolve(path.dirname(args.path))};});
  }
 }};
 const report={revision:5,scope:c.scope,status:'running',baseClosure:{path:c.baseClosure,sha256:_sha(baseBytes)},inputs,outputs,graphs,commands,sourceChanges,nativeAllowed:false};let failure;
 try{
  // Only the reviewer's comment correction is allowed in owned product sources.
  const checked=new Set();for(const row of base.compiled)if(!row.namespace&&!checked.has(row.path)&&/^src\/render\/features\/(volume\/clouds|temporalReconstruction\/clouds)\//.test(row.path)){
   checked.add(row.path);const current=await readFile(row.path),hash=_sha(current);if(hash===row.sha256)continue;const prior=await readFile(row.archive,'utf8'),strip=code=>code.replace(/\/\/[^\n]*/g,'').replace(/\s/g,'');if(row.path!=='src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl'||strip(prior)!==strip(current.toString('utf8')))throw new Error('Unapproved executable product change: '+row.path);sourceChanges.push({path:row.path,before:row.sha256,after:hash,kind:'revision5 reviewer comment correction only'});
  }
  const cpu=await build({entryPoints:{fixtureAssertions:c.cpuEntry},outdir:c.stage,bundle:true,format:'esm',platform:'node',target:'node24',metafile:true,plugins:[capture]});graphs.push({graph,metafile:cpu.metafile});
  const cpuFile=c.stage+'/fixtureAssertions.js',cpuBytes=await readFile(cpuFile),cpuArchive=await _archive(cpuBytes);outputs.push({path:cpuFile,...cpuArchive});
  // Keep a .mjs entry identity for Node's test runner; its source is the exact archived bundle.
  const executable=directory+'/FixtureAssertions.test.mjs';await writeFile(executable,cpuBytes,{flag:'wx'});
  const args=['--max-old-space-size=2048','--test','--test-isolation=none','--test-concurrency=1',executable],run=spawnSync(process.execPath,args,{encoding:'utf8',windowsHide:true});commands.push({command:[process.execPath,...args],exitCode:run.status,stdout:run.stdout,stderr:run.stderr});console.log(run.stdout);if(run.status!==0)throw new Error('Focused fixture assertion CPU tests failed: '+run.stderr);
  graph='component';const component=await build({entryPoints:{sceneWorker:c.workerEntry},outdir:c.stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,legalComments:'eof',plugins:[frozen,capture],alias:{'three/tsl':'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.TSL.js','three/webgpu':'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.WebGPU.js',three:'D:/three-geospatial/three-geospatial/node_modules/three','@takram/three-geospatial/webgpu':path.resolve('tests/browser/cloudTemporal/temporal/referenceFunctions.mjs')}});graphs.push({graph,metafile:component.metafile});
  for(const file of Object.keys(component.metafile.outputs))outputs.push({path:file,...await _archive(await readFile(file))});
  report.reusedOutputs=[];for(const row of baseBuild.outputs)if(row.path!==baseConfig.stage+'/sceneWorker.js'){if(_sha(await readFile(row.archive))!==row.sha256||_sha(await readFile(row.path))!==row.sha256)throw new Error('Reused output identity changed: '+row.path);report.reusedOutputs.push(row);}
  report.reusedAssets=base.rows.filter(row=>row.path.startsWith(baseConfig.stage+'/assets/'));for(const row of report.reusedAssets)if(_sha(await readFile(row.path))!==row.sha256||_sha(await readFile(row.archive))!==row.sha256)throw new Error('Reused asset changed: '+row.path);
  report.currentFiles=[];for(const folder of ['tools/cloudTemporal/temporal','tests/browser/cloudTemporal/temporal','tests/fixtures/cloudTemporal/temporal','tests/render/volume/cloudTemporal/temporal'])for(const file of await _files(folder))report.currentFiles.push({path:file,...await _archive(await readFile(file))});
  for(const file of [configPath,c.baseConfig,'.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction/task.md'])report.currentFiles.push({path:file,...await _archive(await readFile(file))});
  report.drift=[];for(const row of inputs)if(!row.namespace&&_sha(await readFile(row.path))!==row.sha256)report.drift.push(row.path);if(report.drift.length)throw new Error('Active component/CPU input drift');
  const budgetPath='artifacts/migration/cloudTemporal/nativeBudget.json',budgetBytes=await readFile(budgetPath),budget=JSON.parse(budgetBytes);if(!budget.closed||budget.launches.length!==2)throw new Error('Native budget must remain closed 2/2');report.nativeBudget={path:budgetPath,sha256:_sha(budgetBytes),closed:true,launches:2};
  report.status='passed';
 }catch(error){failure=error;report.status='failed';report.error=error.stack??String(error);}
 report.retainedBytes=0;for(const folder of ['.tmp/.build/cloudTemporal','artifacts/migration/cloudTemporal','tools/cloudTemporal','tests/browser/cloudTemporal','tests/render/volume/cloudTemporal','tests/fixtures/cloudTemporal','.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction'])report.retainedBytes+=await _bytes(folder);
 const serialized=JSON.stringify(report,null,2)+'\n';await writeFile(directory+'/closure.json',serialized);await writeFile(directory+'/closure.sha256',_sha(serialized)+'\n');console.log(JSON.stringify({directory,status:report.status,sha256:_sha(serialized),inputs:inputs.length,outputs:outputs.length,retainedBytes:report.retainedBytes,drift:report.drift}));if(report.retainedBytes>baseConfig.maximumRetainedBytes)throw new Error('Task storage exceeds 512MiB');if(failure)throw failure;
}
/** @private Enumerate only explicitly owned small fixture/tool source directories. */
async function _files(folder){const files=[];for(const entry of await readdir(folder,{withFileTypes:true})){const file=folder+'/'+entry.name;if(entry.isDirectory())files.push(...await _files(file));else files.push(file);}return files;}
/** @private Count named task trees without copying, deleting or following unrelated roots. */
async function _bytes(folder){let sum=0;for(const entry of await readdir(folder,{withFileTypes:true})){const file=folder+'/'+entry.name;sum+=entry.isDirectory()?await _bytes(file):(await stat(file)).size;}return sum;}
/** @private Exact content identity for compiler and preserved artifact bytes. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
if(process.argv[1]?.endsWith('verifyFixtureAssertions.mjs'))await main(process.argv[2]??'tools/cloudTemporal/temporal/fixtureAssertionsConfig.json');
