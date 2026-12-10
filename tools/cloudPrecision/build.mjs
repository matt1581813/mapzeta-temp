import {build,version} from 'esbuild';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {storage} from './offline.mjs';

/** Bundle only the inert precision Worker and retain exactly the compiler's input/output bytes.
 * @param {string} configPath Owned config naming stage,artifacts,taskDirectory and read-only archive stores.
 * @returns {Promise<void>} Frozen build report, isolated Worker and input identities; no GPU execution.
 * @throws {Error} Build, archive, current-source identity or storage gate failure.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=c.artifacts+'/build/'+id,stores=[...c.referenceStores],report={id,status:'running',nativeRun:false,shaderCompilationRun:false,compiler:{esbuild:version,node:process.version,nodeArguments:process.execArgv},command:{executable:process.execPath,args:[...process.execArgv,...process.argv.slice(1)]},inputs:[],outputs:[],evidence:[],drift:[]};
 await mkdir(directory,{recursive:true});await mkdir(c.stage,{recursive:true});await mkdir(c.artifacts+'/sourceStore',{recursive:true});
 for(const parent of c.referenceStoreParents)for(const entry of await readdir(parent,{withFileTypes:true}))if(entry.isDirectory())stores.push(parent+'/'+entry.name+'/sourceStore');let failure;
 try{
  const capture={name:'precision-exact-compiler-bytes',setup(plugin){
   // onLoad returns the same immutable byte buffer that the archive identity describes.
   plugin.onLoad({filter:/\.(ts|js|mjs|wgsl|json)$/,namespace:'file'},async args=>{const bytes=await readFile(args.path),row=await _capture(c,stores,path.relative(process.cwd(),args.path).replaceAll('\\','/'),bytes);report.inputs.push(row);const extension=path.extname(args.path);return {contents:bytes,loader:extension==='.ts'?'ts':extension==='.wgsl'?'text':extension==='.json'?'json':'js'};});
  }};
  const result=await build({entryPoints:{probeWorker:'tests/browser/cloudPrecision/probeWorker.mjs'},outdir:c.stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},write:false,metafile:true,legalComments:'eof',plugins:[capture]});report.metafile=result.metafile;
  for(const output of result.outputFiles){const file=path.relative(process.cwd(),output.path).replaceAll('\\','/');await writeFile(file,output.contents);report.outputs.push(await _capture(c,stores,file,output.contents));}
  const html=await readFile('tests/browser/cloudPrecision/index.html');await writeFile(c.stage+'/index.html',html);report.outputs.push(await _capture(c,stores,c.stage+'/index.html',html));
  const pointerPath=c.artifacts+'/latestOffline.json',pointer=JSON.parse(await readFile(pointerPath,'utf8')),offlineBytes=await readFile(pointer.path);if(_sha(offlineBytes)!==pointer.sha256)throw new Error('Offline report identity changed');const offline=JSON.parse(offlineBytes);if(offline.status!=='passed-offline')throw new Error('Offline prerequisite did not pass');
  for(const row of [...offline.generatedInputs,...offline.shaders])if(_sha(await readFile(row.path))!==row.sha256)throw new Error('Offline generated identity changed: '+row.path);
  for(const file of [configPath,'tools/cloudPrecision/build.mjs','package-lock.json',c.taskDirectory+'/task.md',c.taskDirectory+'/reviewPreparation.md',pointerPath,pointer.path,c.stage+'/probeInputs.json',c.stage+'/programs.json',...offline.shaders.map(row=>row.path)])report.evidence.push(await _capture(c,stores,file,await readFile(file)));
  for(const row of [...report.inputs,...offline.sourceIdentities.filter(row=>row.path.startsWith('src/'))]){const current=_sha(await readFile(row.path));if(current!==row.sha256)report.drift.push({path:row.path,compiledOrOfflineSHA:row.sha256,currentSHA:current});}if(report.drift.length)throw new Error('Compiler/offline sources changed during preparation; review exact drift before using probe');
  report.nodeExecutable={path:process.execPath,sha256:_sha(await readFile(process.execPath))};report.status='passed-isolated-build';
 }catch(error){failure=error;report.status='failed';report.error=error.stack??String(error);}
 report.storage=await storage(c);await writeFile(directory+'/results.json',JSON.stringify(report,null,2)+'\n');await writeFile(c.artifacts+'/latestBuild.json',JSON.stringify({path:directory+'/results.json',sha256:_sha(await readFile(directory+'/results.json'))},null,2)+'\n');
 console.log(JSON.stringify({directory,status:report.status,compilerInputs:report.inputs.length,outputs:report.outputs.map(row=>({path:row.path,bytes:row.bytes,sha256:row.sha256})),reusedInputs:report.inputs.filter(row=>row.reusedReadOnlyArchive).length,storage:report.storage}));if(report.storage.newBytes>c.maximumNewBytes||report.storage.combinedBytes>c.maximumCombinedBytes)throw new Error('Storage cap exceeded');if(failure)throw failure;
}
/** @private Reuse verified content-addressed prior bytes; archive only bytes that are genuinely new.
 * @param {object} c Owned artifacts path. @param {string[]} stores Prior read-only stores.
 * @param {string} file Source label. @param {Uint8Array} bytes Exact compiler or evidence bytes.
 * @returns {Promise<object>} Path,verified archive,SHA,size and reuse flag. @throws {Error} Corrupt archive or IO failure.
 */
async function _capture(c,stores,file,bytes){const sha256=_sha(bytes);for(const store of stores){const archive=store+'/'+sha256;let existing;try{existing=await readFile(archive);}catch(error){if(error.code==='ENOENT')continue;throw error;}if(_sha(existing)!==sha256)throw new Error('Read-only archive corrupt: '+archive);return {path:file,archive,sha256,bytes:bytes.length,reusedReadOnlyArchive:true};}const archive=c.artifacts+'/sourceStore/'+sha256;try{await writeFile(archive,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}if(_sha(await readFile(archive))!==sha256)throw new Error('Owned archive corrupt');return {path:file,archive,sha256,bytes:bytes.length,reusedReadOnlyArchive:false};}
/** @private @param {Uint8Array} bytes Exact source/output bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
if(process.argv[1]?.endsWith('build.mjs'))await main(process.argv[2]??'tools/cloudPrecision/config.json');
