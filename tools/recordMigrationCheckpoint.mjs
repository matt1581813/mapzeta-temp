import assert from 'node:assert/strict';
import {readFile,writeFile,readdir,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';

/** @private Read one actual retained JSON record. */
async function _json(path){return JSON.parse(await readFile(path,'utf8'));}
/** @private An old gate may publish only one actual metadata format;absence is not a fabricated pass. */
async function _optional(path){try{return await _json(path);}catch(error){if(error.code!=='ENOENT')throw error;return undefined;}}
/** @private Hash the precise recorded bytes. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Save one complete recoverable record. */
async function _save(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Enumerate only declared project roots;no unrelated workspace or resource scan is used. */
async function _files(path){const rows=[];for(const item of await readdir(path,{withFileTypes:true})){const child=path+'/'+item.name;if(item.isDirectory())rows.push(...await _files(child));else rows.push(child);}return rows;}
/** @private Read the actual existing result path,including the two original quality runners' JSON envelopes. */
async function _resultPath(log){const value=await readFile(log,'utf8'),paths=value.match(/[A-Z]:\\[^\r\n]*?\.json/g);let path;if(paths?.length)path=paths.at(-1);else{const line=value.split(/\r?\n/).find(line=>line.startsWith('{')&&line.includes('output'));path=JSON.parse(line).output+'/quality.json';}return path.replaceAll('\\','/').replace(process.cwd().replaceAll('\\','/')+'/','');}

/** Record a separately accepted migration slice from actual tests/builds with source-bound rollback.
 * @param {string} configPath Feature evidence paths,expected exact product edits,Node/strict requirements and inventory updates.
 * @returns {Promise<void>} Validated gate identities,current source snapshot,diff and explicitly incomplete remaining scope.
 * @throws {Error} Missing/failing evidence,changed tested bytes or an unexpected product/core edit;never relaxes a gate.
 */
export async function main(configPath){
 const c=await _json(configPath),out=c.directory+'/checkpoint',baseline=await _json(c.baseline),previous=new Map(baseline.files.map(item=>[item.path,item])),progress=await _json(c.regressionProgress),checked=new Map(),gates=[];let identities=0;
 const recordedBuilds=new Map();for(const path of c.recordedBuildManifests??[]){const bytes=await readFile(path);recordedBuilds.set(_sha(bytes),{path,bytes,record:JSON.parse(bytes.toString('utf8'))});}
 assert.equal(progress.status,'completed');assert.equal(progress.completed.length,c.freshGates);assert.equal(progress.reuse.length,c.reusedGates);
 /** Validate the actual available source/output records,without inventing sidecars or treating a filename as proof. */
 async function verify(item){let actual=checked.get(item.path);if(actual===undefined){actual=_sha(await readFile(item.path));checked.set(item.path,actual);}assert.equal(actual,item.sha256,item.path);identities++;}
 /** Verify actual gate metadata,including the matched-Worker runner's original sourceManifest format.
  * Modification:Codex,2026-11-01;accept the existing real format instead of manufacturing a differently named evidence sidecar.
  */
 async function verifyMetadata(path){const ordinaryPath=dirname(path)+'/buildMetadata.json',ordinary=await _optional(ordinaryPath),specific=await _optional(dirname(path)+'/testBuildMetadata.json'),sourceManifest=await _optional(dirname(path)+'/sourceManifest.json');assert.ok(ordinary!==undefined||specific!==undefined||sourceManifest!==undefined,path);if(ordinary!==undefined)for(const item of [...ordinary.sources,...ordinary.outputs])await verify(item);for(const item of [...(specific?.sources??[]),...(sourceManifest?.sources??[])]){
   // A rebuild changes the live manifest's recordedAt. Verify this gate's exact retained manifest bytes,
   // then its entire actual source/output closure above;never substitute today's manifest for an older native run.
   if(item.path==='artifacts/framework/buildMetadata.json'){const retained=recordedBuilds.get(item.sha256),bytes=retained?.bytes??await readFile(ordinaryPath);assert.equal(_sha(bytes),item.sha256,retained?.path??ordinaryPath);if(ordinary===undefined){const recorded=retained.record;for(const input of [...recorded.sources,...recorded.outputs])await verify(input);}identities++;}
   else await verify(item);
  }return {ordinary:ordinary!==undefined,test:specific!==undefined,sourceManifest:sourceManifest!==undefined};}
 for(const row of [...progress.completed,...progress.reuse]){if(row.code!==undefined)assert.equal(row.code,0);const path=row.result??await _resultPath(row.log),result=await _json(path);assert.ok(result.status==='passed'||result.passed===true,path);const metadata=await verifyMetadata(path);gates.push({name:row.name,result:path,resultSha256:_sha(await readFile(path)),log:row.log,metadata,reused:row.code===undefined});}
 const supplemental=[];for(const row of c.supplemental??[]){const result=await _json(row.path);assert.equal(result.status,row.expectedStatus);supplemental.push({...row,sha256:_sha(await readFile(row.path)),metadata:await verifyMetadata(row.path)});}
 const unit=await readFile(c.unitLog,'utf8'),strict=await readFile(c.strictLog,'utf8');assert.match(unit,new RegExp('pass '+c.nodeTests+'(?:\\r?\\n|$)'));assert.match(unit,/fail 0/);for(const environment of ['main','render','resource','tests'])assert.ok(strict.includes('Checked tsconfig.'+environment+'.json'));
 const build=await _json('artifacts/framework/buildMetadata.json');for(const item of [...build.sources,...build.outputs])await verify(item);assert.equal(build.graphs.length,3);
 const paths=new Set(baseline.files.map(item=>item.path));for(const directory of ['src','tests','tools','docs','.skill','dist'])for(const path of await _files(directory))paths.add(path);for(const path of [configPath,c.regressionProgress,...c.retainedSources])paths.add(path);
 const actualProduct=[];for(const path of [...paths].sort())if(path.startsWith('src/')){const bytes=await readFile(path);if(_sha(bytes)!==previous.get(path)?.sha256)actualProduct.push(path);}assert.deepEqual(actualProduct,c.productChanges.toSorted());for(const item of baseline.files)if(item.path.startsWith('packages/cesiumCore/'))assert.equal(_sha(await readFile(item.path)),item.sha256,item.path);
 const inventory=await _json('docs/migrationInventory.json');for(const update of c.inventoryUpdates){const module=inventory.modules.find(item=>item.number===update.number);module.status=update.status;module.completedComponents??=[];if(!module.completedComponents.some(item=>item.evidence===out+'/provenance.json'))module.completedComponents.push({...update.component,evidence:out+'/provenance.json'});}await _save('docs/migrationInventory.json',inventory);
 const version=await _json('docs/versionBaseline.json');version.implementationState=c.status;Object.assign(version.frameworkEvidence,{currentAcceptanceCheckpoint:out+'/provenance.json',currentCheckpointBrowserGroups:gates.length,currentBrowserGroups:gates.length,currentUnitTestsPassed:c.nodeTests});if(c.globalRegression===true)version.frameworkEvidence.currentGlobalBrowserGroupsCheckpoint=out+'/provenance.json';await _save('docs/versionBaseline.json',version);
 await mkdir(out+'/sourceSnapshot/sourceStore',{recursive:true});const files=[],changes=[];
 for(const path of [...paths].sort()){const bytes=await readFile(path),sha256=_sha(bytes),before=previous.get(path),snapshot=before?.sha256===sha256?before.snapshot:out+'/sourceSnapshot/sourceStore/'+sha256;if(before?.sha256!==sha256){await writeFile(snapshot,bytes);changes.push({path,change:before===undefined?'added':'modified',previous:before?.snapshot,previousSha256:before?.sha256,sha256,snapshot});}assert.equal(_sha(await readFile(snapshot)),sha256,snapshot);files.push({path,sha256,snapshot});}
 await _save(out+'/sourceSnapshot/manifest.json',{recordedAt:new Date().toISOString(),baseline:c.baseline,scope:c.status,files});await _save(out+'/sourceDiff.json',{baseline:c.baseline,baselineQualification:c.baselineQualification,changes});await _save(out+'/gateResults.json',{fresh:c.freshGates,reused:c.reusedGates,total:gates.length,identities,uniquePaths:checked.size,gates,supplemental});await writeFile(out+'/buildMetadata.json',await readFile('artifacts/framework/buildMetadata.json'));
 await _save(out+'/provenance.json',{recordedAt:new Date().toISOString(),status:c.status,baseline:c.baseline,sourceSnapshot:out+'/sourceSnapshot/manifest.json',sourceFiles:files.length,sourceAndSnapshotMismatches:0,productChanges:actualProduct,coreChanges:0,ordinaryEntries:3,ordinarySourceInputs:build.sources.length,ordinaryMetafileInputs:Object.keys(build.metafile.inputs).length,sceneProtocol:c.sceneProtocol,resourceProtocol:9,corePackage:'0.1.0-mapzeta.3',node:{passed:c.nodeTests,failed:0,log:c.unitLog},strict:c.strictLog,browser:{fresh:c.freshGates,reused:c.reusedGates,total:gates.length,gateResults:out+'/gateResults.json'},supplemental,sourceDiff:out+'/sourceDiff.json',unfavorableEvidence:c.unfavorableEvidence,notRun:c.notRun,rollback:c.rollback});
 console.log(JSON.stringify({checkpoint:out,sourceFiles:files.length,changes:changes.length,productChanges:actualProduct.length,coreChanges:0,gates:gates.length,identities}));
}
try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
