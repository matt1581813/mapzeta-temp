import {build} from 'esbuild';
import {readFile,writeFile,mkdir,copyFile,readdir,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import path from 'node:path';

/** Execute CPU, strict or isolated build; this program has no browser/GPU entry.
 * @param {string} configPath Offline paths. @param {string} mode cpu, strict or build.
 * @returns {Promise<void>} Immutable per-run evidence and exact compiler input bytes.
 * @throws {Error} Any failed gate, preserved in its run directory.
 */
export async function main(configPath,mode){
 const c=JSON.parse(await readFile(configPath,'utf8')),id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=c.artifacts+'/'+mode+'/'+id,inputs=[],outputs=[];
 await mkdir(directory+'/sourceStore',{recursive:true});await mkdir(c.stage,{recursive:true});let graph=mode;
 const capture={name:'temporal-exact-inputs',setup(plugin){
  /** Archive precisely the bytes returned to esbuild, per graph. */
  plugin.onLoad({filter:/\.(ts|js|mjs|wgsl|json)$/,namespace:'file'},async args=>{const bytes=await readFile(args.path),sha256=_sha(bytes),archive=directory+'/sourceStore/'+sha256;await _store(archive,bytes);inputs.push({graph,path:path.relative(process.cwd(),args.path).replaceAll('\\','/'),sha256,archive,bytes:bytes.length});const extension=path.extname(args.path);return {contents:bytes.toString('utf8'),loader:extension==='.ts'?'ts':extension==='.wgsl'?'text':extension==='.json'?'json':'js'};});
 }};
 const original=JSON.parse(await readFile('artifacts/migration/cloudTemporal/baseline/manifest.json','utf8')),accepted=JSON.parse(await readFile(c.artifacts+'/baseline/manifest.json','utf8'));
 const frozen={name:'temporal-frozen-oracles',setup(plugin){
  plugin.onResolve({filter:/^cloud-(accepted|original)-view$/},args=>({path:'src/render/features/volume/clouds/CloudViewPass.ts',namespace:args.path==='cloud-accepted-view'?'acceptedCloud':'originalCloud'}));
  plugin.onResolve({filter:/^cloud-frozen-view-pass$/},()=>({path:'src/render/features/volume/clouds/CloudViewPass.ts',namespace:'originalCloud'}));
  plugin.onResolve({filter:/^cloud-frozen-view-wgsl$/},()=>({path:'src/render/features/volume/clouds/shaders/cloudView.wgsl',namespace:'originalCloud'}));
  plugin.onResolve({filter:/^cloud-frozen-geometry-wgsl$/},()=>({path:'src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl',namespace:'originalCloud'}));
  for(const namespace of ['acceptedCloud','originalCloud']){
   // Freeze the entire physical cloud shader dependency subtree, so shared-core extraction
   // in the candidate cannot silently change the supposedly independent full oracle.
   plugin.onResolve({filter:/^\./,namespace},args=>{const resolved=path.posix.normalize(path.posix.join(path.posix.dirname(args.importer),args.path)).replace(/\.js$/,'.ts');if(resolved.startsWith('src/render/features/volume/clouds/'))return {path:resolved,namespace};return {path:path.resolve(resolved),namespace:'file'};});
   plugin.onLoad({filter:/.*/,namespace},async args=>{const manifest=namespace==='acceptedCloud'?accepted:original,root=namespace==='acceptedCloud'?c.artifacts+'/baseline':'artifacts/migration/cloudTemporal/baseline',row=manifest.rows.find(row=>row.path===args.path),archive=root+'/sourceStore/'+row.sha256,bytes=await readFile(archive);if(_sha(bytes)!==row.sha256)throw new Error('Frozen oracle identity mismatch');inputs.push({graph,namespace,path:args.path,archive,sha256:row.sha256,bytes:bytes.length});return {contents:bytes.toString('utf8'),loader:args.path.endsWith('.wgsl')?'text':'ts',resolveDir:path.resolve(path.dirname(args.path))};});
  }
 }};
 const report={mode,createdAt:new Date().toISOString(),configPath,inputs,outputs,commands:[],graphs:[]};let failed;
 try{
  if(mode==='cpu'){
   const entries=['tests/render/volume/cloudTemporal/temporal/CloudTemporal.test.mjs','tests/render/volume/cloudTemporal/CloudViewPass.test.mjs','tests/render/volume/cloudTemporal/FixtureSurface.test.mjs','tests/render/volume/cloudScene/CloudFrameCoordinates.test.mjs','tests/render/volume/cloudPass/CloudEnvironment.test.mjs'];
   const result=await build({entryPoints:entries,outdir:c.stage+'/cpu',outbase:'tests/render/volume',bundle:true,format:'esm',platform:'node',target:'node24',loader:{'.wgsl':'text'},alias:_aliases(),metafile:true,plugins:[capture]});report.graphs.push(result.metafile);
   const bundles=[];for(const [file,description] of Object.entries(result.metafile.outputs))if(description.entryPoint){const bytes=await readFile(file),archive=directory+'/bundles/'+path.basename(file);await mkdir(path.dirname(archive),{recursive:true});await writeFile(archive,bytes,{flag:'wx'});bundles.push(archive);outputs.push({path:file,archive,sha256:_sha(bytes),bytes:bytes.length});}
   _run(['--test','--test-isolation=none','--test-concurrency=1',...bundles],report,directory,'tests');
  }else if(mode==='strict'){
   for(const project of c.strictProjects)_run(['node_modules/typescript/bin/tsc','--noEmit','-p',project],report,directory,project);
  }else if(mode==='build'){
   graph='component';const component=await build({entryPoints:{sceneWorker:'tests/browser/cloudTemporal/temporal/sceneWorker.mjs',stageOneWorker:'tests/browser/cloudTemporal/temporal/stageOneWorker.mjs'},outdir:c.stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},alias:_aliases(),metafile:true,legalComments:'eof',plugins:[frozen,capture]});report.graphs.push({graph,metafile:component.metafile});
   graph='ordinary';const ordinary=await build({entryPoints:{mapzeta:'src/index.ts','workers/sceneWorker':'src/render/sceneWorker.ts','workers/resourceWorker':'src/resource/resourceWorker.ts'},outdir:c.stage+'/ordinary',bundle:true,splitting:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,legalComments:'eof',plugins:[capture]});report.graphs.push({graph,metafile:ordinary.metafile});
   for(const [file,description] of Object.entries(ordinary.metafile.outputs))if(description.entryPoint){const sourceClosure=new Set(),seen=new Set(),pending=[file];while(pending.length){const name=pending.pop();if(seen.has(name))continue;seen.add(name);const item=ordinary.metafile.outputs[name];for(const source of Object.keys(item.inputs))sourceClosure.add(source);for(const imported of item.imports)if(!imported.external)pending.push(imported.path);}for(const source of sourceClosure){if(source.startsWith('tests/')||source.includes('cloudForkReference'))throw new Error('Fixture/reference in ordinary graph');if(description.entryPoint==='src/index.ts'&&(source.startsWith('src/render/')||source.startsWith('src/resource/')))throw new Error('Execution owner in main graph');}report.graphs.push({entry:description.entryPoint,sourceClosure:[...sourceClosure].sort()});}
   for(const result of [component,ordinary])for(const file of Object.keys(result.metafile.outputs)){const bytes=await readFile(file),archive=directory+'/outputs/'+path.relative(c.stage,file);await mkdir(path.dirname(archive),{recursive:true});await writeFile(archive,bytes,{flag:'wx'});outputs.push({path:file,archive,sha256:_sha(bytes),bytes:bytes.length});}
   // Fixed assets come only from the accepted local first-stage build. No fetch or dependency installation.
   await mkdir(c.stage+'/assets',{recursive:true});for(const name of ['local_weather.png','turbulence.png','shape.bin','shape_detail.bin','stbn.bin','physicalLuts.json'])await copyFile('.tmp/.build/cloudTemporal/assets/'+name,c.stage+'/assets/'+name);
  }else throw new Error('Unknown offline mode');
  report.status='passed';
 }catch(error){report.status='failed';report.error=error.stack;failed=error;}
 report.retainedBytes=await _bytes('.tmp/.build/cloudTemporal')+await _bytes('artifacts/migration/cloudTemporal')+await _bytes('tools/cloudTemporal')+await _bytes('tests/browser/cloudTemporal')+await _bytes('tests/render/volume/cloudTemporal')+await _bytes('tests/fixtures/cloudTemporal')+await _bytes('.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction');
 await writeFile(directory+'/results.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({directory,status:report.status,inputs:inputs.length,outputs:outputs.length,retainedBytes:report.retainedBytes}));if(report.retainedBytes>c.maximumRetainedBytes)throw new Error('Task total exceeds 512MiB');if(failed)throw failed;
}
/** @private Run at most one child Node beside this orchestrator; preserve output on failure. */
function _run(args,report,directory,label){const command=['--max-old-space-size=2048',...args],run=spawnSync(process.execPath,command,{encoding:'utf8',windowsHide:true});report.commands.push({command:[process.execPath,...command],status:run.status,stdout:run.stdout,stderr:run.stderr});console.log(label+': '+run.status);if(run.stdout)console.log(run.stdout);if(run.stderr)console.error(run.stderr);if(run.status!==0)throw new Error('Offline command failed: '+label);}
/** @private Content identity of actual bytes. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Concurrent identical compiler acquisitions share immutable content. */
async function _store(file,bytes){try{await writeFile(file,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}}
/** @private Count task-owned storage without following unrelated paths. */
async function _bytes(directory){let total=0;for(const entry of await readdir(directory,{withFileTypes:true})){const file=directory+'/'+entry.name;total+=entry.isDirectory()?await _bytes(file):(await stat(file)).size;}return total;}
/** @private Resolve only existing read-only Three and immutable reference support; no installation. */
function _aliases(){return {'three/tsl':'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.TSL.js','three/webgpu':'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.WebGPU.js',three:'D:/three-geospatial/three-geospatial/node_modules/three','@takram/three-geospatial/webgpu':path.resolve('tests/browser/cloudTemporal/temporal/referenceFunctions.mjs')};}
if(process.argv[1]?.endsWith('offline.mjs'))await main(process.argv[2]??'tools/cloudTemporal/temporal/config.json',process.argv[3]??'cpu');
