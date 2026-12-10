import {readFile,writeFile,mkdir,readdir,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {main as nativeGate} from './runNative.mjs';

/** Freeze a concrete offline delivery and audit original mathematical extraction without starting native work.
 * @param {string} configPath Owned stage config. @param {string} cpu CPU results JSON.
 * @param {string} strict Four strict results JSON. @param {string} build Isolated build results JSON.
 * @returns {Promise<void>} Execution closure, exact current byte store, drift and storage/geometry audit.
 * @throws {Error} Component drift, corrupt archive, scope arithmetic drift or failed offline gate.
 */
export async function main(configPath,cpu,strict,build){
 const c=JSON.parse(await readFile(configPath,'utf8')),id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),root=c.artifacts+'/execution/'+id,rows=[],compiled=[],drift=[],reports=[];await mkdir(root+'/sourceStore',{recursive:true});
 for(const file of [cpu,strict,build]){const report=JSON.parse(await readFile(file,'utf8'));if(report.status!=='passed')throw new Error('Required offline gate did not pass: '+file);reports.push({path:file,sha256:_sha(await readFile(file))});for(const row of [...report.inputs,...report.outputs]){const bytes=await readFile(row.archive);if(_sha(bytes)!==row.sha256)throw new Error('Compiled byte archive corrupt: '+row.archive);compiled.push(row);if(row.namespace)continue;const current=await readFile(row.path),currentSHA=_sha(current);if(currentSHA!==row.sha256){const archive=root+'/sourceStore/'+currentSHA;await _store(archive,current);drift.push({path:row.path,graph:row.graph??report.mode,compiled:row.sha256,current:currentSHA,archive});}}}
 if(drift.some(row=>row.graph!=='ordinary'))throw new Error('Component/CPU execution inputs or outputs changed; retain audit and rebuild affected graph.');
 for(const directory of ['tools/cloudTemporal/temporal','tests/browser/cloudTemporal/temporal','tests/fixtures/cloudTemporal/temporal','tests/render/volume/cloudTemporal/temporal',c.stage+'/assets'])await _visit(directory,rows,root);
 for(const file of [configPath,'package-lock.json','tsconfig.base.json',...c.strictProjects,...reports.map(row=>row.path),'.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction/task.md'])await _capture(file,rows,root);
 const budgetPath='artifacts/migration/cloudTemporal/nativeBudget.json',budget=JSON.parse(await readFile(budgetPath,'utf8'));if(!budget.closed||budget.launches.length!==2)throw new Error('Original native budget must remain closed at 2/2');
 const baseline=JSON.parse(await readFile(c.artifacts+'/baseline/manifest.json','utf8')),geometryAudit=await _geometry(baseline,c.artifacts+'/baseline/sourceStore');
 const width=2560,height=1440,lowWidth=Math.ceil(width/4),lowHeight=Math.ceil(height/4),storage={width,height,lowWidth,lowHeight,targets:[{name:'current.color',format:'rgba32float',width:lowWidth,height:lowHeight,bytes:lowWidth*lowHeight*16},{name:'current.front',format:'r32float',width:lowWidth,height:lowHeight,bytes:lowWidth*lowHeight*4},{name:'current.truncatedLimit',format:'r32float',width:lowWidth,height:lowHeight,bytes:lowWidth*lowHeight*4}]};
 for(let role=0;role<2;role++)for(const [name,format,bytes] of [['color','rgba32float',16],['front','r32float',4],['complete','r8unorm',1]])storage.targets.push({name:'history.'+role+'.'+name,format,width,height,bytes:width*height*bytes});
 storage.textureBytes=storage.targets.reduce((sum,row)=>sum+row.bytes,0);storage.additionalTextureBytes=lowWidth*lowHeight*4+width*height*2;storage.textureCount=storage.viewCount=9;storage.additionalTextures=storage.additionalViews=3;storage.colorAttachmentBytes={bayer:24,resolve:21,limit:32};storage.uniformBytes={view:160,bayer:16,resolveBlock:416,resolveRoles:2,resolveSlotAlignment:512,slotsPerPage:16,expectedAllocatedBytes:160+16+2*512*16};
 const protectedRows=[];for(const file of [budgetPath,'artifacts/migration/cloudTemporal/executionClosure.json','artifacts/migration/cloudTemporal/native/2026-11-13T05-52-51-988Z/raw.json'])protectedRows.push({path:file,sha256:_sha(await readFile(file))});
 const roots=['.tmp/.build/cloudTemporal','artifacts/migration/cloudTemporal','tools/cloudTemporal','tests/browser/cloudTemporal','tests/render/volume/cloudTemporal','tests/fixtures/cloudTemporal','.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction'];let retainedBytes=0;for(const directory of roots)retainedBytes+=await _bytes(directory);
 if(retainedBytes>c.maximumRetainedBytes)throw new Error('Task storage exceeds 512MiB');const closure={createdAt:new Date().toISOString(),status:'implementation/offline checks complete; GPU unaccepted',nativeAllowed:false,reports,rows,compiled,drift,geometryAudit,storage,protectedRows,retainedBytes,maximumRetainedBytes:c.maximumRetainedBytes};
 try{await nativeGate(configPath);}catch(error){closure.nativeGate=error.message;}if(!closure.nativeGate)throw new Error('Native gate did not reject');
 const bytes=JSON.stringify(closure,null,2)+'\n';await writeFile(root+'/closure.json',bytes);await writeFile(root+'/closure.sha256',_sha(bytes)+'\n');console.log(JSON.stringify({closure:root+'/closure.json',sha256:_sha(bytes),currentFiles:rows.length,compiledRows:compiled.length,drift,geometryAudit,storage,retainedBytes}));
}
/** @private Verify verbatim arithmetic bodies; only explicit uniform-to-argument substitutions are admitted. */
async function _geometry(manifest,store){
 const directory='src/render/features/volume/clouds/shaders/',original=async name=>await readFile(store+'/'+manifest.rows.find(row=>row.path===directory+name).sha256,'utf8'),world=await original('cloudWorldSampling.wgsl'),scene=await original('cloudSceneGeometry.wgsl'),view=await original('cloudView.wgsl'),current=await readFile(directory+'cloudGeometryMath.wgsl','utf8'),checks=[];
 for(const name of ['cloudPairAdd','cloudPairMultiply','cloudPositionDot'])_equal(name,_body(world,name),_body(current,name),checks);
 for(const name of ['cloudScenePairLess','cloudScenePairDivide','cloudScenePosition','cloudScenePositionAlong'])_equal(name,_body(scene,name),_body(current,name),checks);
 _equal('cloudSceneSphere explicit radius',_body(scene,'cloudSceneSphere').replace('vec2f(cloudCoordinates.rows[0].w,cloudCoordinates.rows[8].w)','baseRadius'),_body(current,'cloudSceneSphereAtRadius'),checks);
 _equal('cloudPositionFromEcef explicit B',_body(world,'cloudPositionFromEcef').replace('let c=cloudCoordinates.rows;','').replace('c[0][i]','mappingHigh[i]').replace('c[8][i]','mappingLow[i]'),_body(current,'cloudPositionFromEcefWithMapping'),checks);
 const height=world.slice(world.indexOf('let radiusSquared='),world.indexOf('return CloudWorldPoint'));_equal('paired radial height',height,_body(current,'cloudHeightFromSquare').replace('return height;',''),checks);
 let interval=view.slice(view.indexOf('let earth='),view.indexOf('if(surface.valid)'));interval=interval.replace('let p=cloudParameters.rows[18];','').replaceAll('cloudSceneSphere(origin,direction,0)','cloudSceneSphereAtRadius(origin,direction,0,baseRadius)').replaceAll('cloudSceneSphere(origin,direction,p.x)','cloudSceneSphereAtRadius(origin,direction,p.x,baseRadius)').replaceAll('cloudSceneSphere(origin,direction,p.y)','cloudSceneSphereAtRadius(origin,direction,p.y,baseRadius)').replaceAll('point.height','pointHeight').replaceAll('cloudView.viewport.w','maxRayDistance');_equal('unclipped shell branches',interval,_body(current,'cloudSceneUnclippedInterval').replace('return CloudShellInterval(entry,end);',''),checks);
 if(/cloudCoordinates|cloudParameters|cloudView/.test(current))throw new Error('Shared geometry still reads a global uniform');
 const currentView=await readFile(directory+'cloudView.wgsl','utf8'),clip=view.match(/if\(surface\.valid\)\{[^\n]+/)[0];if(!currentView.includes(clip.replace('end=vec2f(opaqueDistance,0);','end=vec2f(opaqueDistance,0);truncatedLimit=opaqueDistance;')))throw new Error('Original surface clip statement changed');checks.push('original surface clipping statement preserved, guide assignment only');return checks;
}
/** @private Extract the exact WGSL body with nested braces. */
function _body(code,name){const start=code.indexOf('{',code.indexOf('fn '+name+'('));let depth=1,end=start+1;for(;depth;end++){if(code[end]==='{')depth++;if(code[end]==='}')depth--;}return code.slice(start+1,end-1);}
/** @private Ignore only formatting/comments; never rewrite or reorder arithmetic. */
function _equal(label,original,current,checks){const normalize=code=>code.replace(/\/\/[^\n]*/g,'').replace(/\s/g,'');if(normalize(original)!==normalize(current))throw new Error('Pure extraction changed arithmetic: '+label);checks.push(label);}
/** @private Capture one active file as exact content-addressed bytes. */
async function _capture(file,rows,root){const bytes=await readFile(file),sha256=_sha(bytes),archive=root+'/sourceStore/'+sha256;await _store(archive,bytes);rows.push({path:file,sha256,archive,bytes:bytes.length});}
/** @private Visit only the named owned subtree. */
async function _visit(directory,rows,root){for(const entry of await readdir(directory,{withFileTypes:true})){const file=directory+'/'+entry.name;if(entry.isDirectory())await _visit(file,rows,root);else await _capture(file,rows,root);}}
/** @private Store once and preserve any prior identical archive. */
async function _store(file,bytes){try{await writeFile(file,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}}
/** @private Compute SHA256 over exact bytes. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Count only task-owned storage without modifying files. */
async function _bytes(directory){let total=0;for(const entry of await readdir(directory,{withFileTypes:true})){const file=directory+'/'+entry.name;total+=entry.isDirectory()?await _bytes(file):(await stat(file)).size;}return total;}
if(process.argv[1]?.endsWith('prepareExecution.mjs'))await main(...process.argv.slice(2));
