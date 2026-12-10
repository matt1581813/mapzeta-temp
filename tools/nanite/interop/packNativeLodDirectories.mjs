import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inspectNativeLodDirectory} from './inspectNativeLodDirectory.mjs';
/** @private Identify exact sidecar/source bytes, independent of disk paths. */
/** Generate independent versioned metadata sidecars without rewriting accepted geometry payloads.
 * @param {{rawDirectory:string,encodedDirectory:string,engineDirectory:string,resources:string[],maximumBlockBytes:number,meshoptModule:string,outputDirectory:string}} config Read-only v3/raw/source inputs and a fresh sidecar directory.
 * @returns {Promise<object>} Sidecar descriptors bound to the exact base manifest and raw/source inspection.
 * @throws {Error} On unsupported metadata, codec mismatch or any preexisting output.
 */
export async function packNativeLodDirectories(config){
  const formatVersion=config.formatVersion??1;assert(formatVersion===1||formatVersion===2);
  const report=await inspectNativeLodDirectory(config),manifestBytes=await readFile(resolve(config.encodedDirectory,'manifest.json')),manifest=JSON.parse(manifestBytes),raw=JSON.parse(await readFile(resolve(config.rawDirectory,'manifest.json'),'utf8'));
  assert.equal(manifest.prototypeVersion,3);assert.equal(manifest.engineCommit,report.engineCommit);const blocks=new Map(manifest.blocks.map(b=>[b.id,b])),rawBlocks=new Map(raw.blocks.map(b=>[b.id,b]));
  const {MeshoptEncoder,MeshoptDecoder}=await import(pathToFileURL(config.meshoptModule).href);await Promise.all([MeshoptEncoder.ready,MeshoptDecoder.ready]);await mkdir(config.outputDirectory);
  const resources=[];
  for(const inspected of report.resources){
    const resource=manifest.resources.find(r=>r.id===inspected.id),mesh=raw.meshes.find(m=>m.root===resource.rootBlock);assert.equal(mesh.numRootPages,1);
    const readWords=async field=>{if(!mesh[field])return [];const block=rawBlocks.get(mesh[field]),bytes=await readFile(resolve(config.rawDirectory,block.file));return Array.from({length:bytes.length/4},(_,i)=>bytes.readUInt32LE(i*4));};
    let vertices=0,indices=0;
    const pages=inspected.pages.map(p=>{const startVertex=vertices,startIndex=indices,clusters=p.clusters.map(c=>{const item={vertices:c.vertices,triangles:c.triangles,flags:c.flags,vertexBase:vertices,indexBase:indices};vertices+=c.vertices;indices+=c.triangles*3;return item;}),descriptor=p.pageIndex===0?blocks.get(resource.rootBlock):blocks.get(resource.streamBlock).segments.find(s=>s.pageIndex===p.pageIndex);return {byteLength:descriptor.byteLength,dependencies:p.dependencies,vertexBase:startVertex,indexBase:startIndex,vertexCount:vertices-startVertex,triangleCount:(indices-startIndex)/3,clusters};});
    const groups=inspected.groups.map(g=>({pages:g.pages,parts:g.parts.map(p=>({page:p.page,firstCluster:p.firstCluster,numClusters:p.numClusters,leafCounter:p.initialLeafCounter,locations:p.hierarchy.map(l=>l.node*4+l.child)})),parents:g.parents.map(p=>{const group=inspected.groups.findIndex(g=>g.fixupPage===p.parentGroups[0].fixupPage&&g.index===p.parentGroups[0].index),part=inspected.groups[group].parts.findIndex(t=>t.fixupPage===p.partFixupPage&&t.fixupIndex===p.partFixupIndex);assert(group>=0&&part>=0);return {group,part,clusters:p.clusters};})}));
    const directory={format:'native-lod-directory-v'+formatVersion,engineCommit:report.engineCommit,resource:inspected.id,hierarchy:await readWords('HierarchyNodes'),roots:inspected.roots,rootReferences:inspected.rootReferences.flatMap(r=>[r.node,r.child,r.page,r.cluster]),pageRanges:await readWords('PageRangeLookup'),pages,groups,vertexCount:vertices,indexCount:indices};
    if(formatVersion===2)directory.clusterLod=inspected.pages.flatMap(p=>p.clusters.flatMap(c=>c.lodWords));
    const text=JSON.stringify(directory),bytes=Buffer.from(text+' '.repeat((4-Buffer.byteLength(text)%4)%4)),encoded=MeshoptEncoder.encodeVertexBuffer(bytes,bytes.length/4,4),decoded=new Uint8Array(bytes.length);MeshoptDecoder.decodeVertexBuffer(decoded,decoded.length/4,4,encoded);assert.deepEqual(Buffer.from(decoded),bytes);
    const file=inspected.id+'.lod.meshopt';await writeFile(resolve(config.outputDirectory,file),encoded,{flag:'wx'});await writeFile(resolve(config.outputDirectory,inspected.id+'.lod.json'),text+'\n',{flag:'wx'});
    resources.push({resource:inspected.id,file,byteLength:bytes.length,storedByteLength:encoded.length,geometry:resource});
  }
  const result={format:'native-lod-sidecars-v1',engineCommit:report.engineCommit,resources};await writeFile(resolve(config.outputDirectory,'manifest.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});await writeFile(resolve(config.outputDirectory,'sourceInspection.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});return result;
}
/** Run one explicit offline configuration; no UE/GPU or geometry re-encoding is performed.
 * @param {string} path JSON containing pack inputs and a fresh outputDirectory.
 * @returns {Promise<void>} Saves sidecars and prints actual encoded/decoded metadata sizes.
 * @throws {Error} For pack or filesystem failure.
 */
export async function main(path){const result=await packNativeLodDirectories(JSON.parse(await readFile(path,'utf8')));process.stdout.write(JSON.stringify(result.resources.map(r=>({resource:r.resource,decodedBytes:r.byteLength,encodedBytes:r.storedByteLength})))+'\n');}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main(resolve(process.argv[2]??'tools/nanite/interop/nativeLodSidecarConfig.json'));
