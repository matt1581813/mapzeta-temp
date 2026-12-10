import assert from 'node:assert/strict';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {crc32} from 'node:zlib';
import {resolve,basename} from 'node:path';
import {pathToFileURL} from 'node:url';

const engineCommit='726c6b8ecaf688541ecab4dac2c4829a86afec84';

/** Expand a pinned UE FPageRangeKey at the disk metadata boundary.
 * @param {number} key Unsigned 32-bit native key: count5/start25/streaming1/multi1.
 * @param {readonly number[]} lookup Dictionary of nonempty, non-multi range keys.
 * @param {number} pageCount Resource-local page namespace bound.
 * @returns {number[]} Referenced resource-local pages; no residency or LOD inference.
 * @throws {Error} For invalid keys, dictionary records or page ranges.
 */
export function readNativePageRange(key,lookup,pageCount){
  assert(Number.isInteger(key)&&key>=0&&key<=0xffffffff);
  const count=key&31,start=(key>>>5)&0x1ffffff,pages=[];
  if((key&0x80000000)!==0){
    assert(start+count<=lookup.length);
    for(let i=0;i<count;i++){const range=lookup[start+i];assert(Number.isInteger(range)&&range>=0&&range<=0x7fffffff&&(range&31)!==0);const n=range&31,first=(range>>>5)&0x1ffffff;assert(first+n<=pageCount);for(let j=0;j<n;j++)pages.push(first+j);}
  }else{assert(start+count<=pageCount);for(let i=0;i<count;i++)pages.push(start+i);}
  return pages;
}

/** @private Hash actual retained bytes; used for data, source and report identities. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Decode binary16 error magnitudes; retain signed zero/negative fallback state and legal infinity. */
function _half(word){const sign=(word&0x8000)!==0?-1:1,e=(word>>>10)&31,m=word&1023;assert(e!==31||m===0,'NaN is not a native LOD bound.');return sign*(e===31?Infinity:e===0?m*2**-24:(1+m/1024)*2**(e-15));}
/** @private JSON cannot represent infinity, so preserve its sentinel explicitly. */
function _error(value){return value===Infinity?'Infinity':value===-Infinity?'-Infinity':value;}
/** @private Read one bounded canonical block; source files remain read-only and checks run only at disk ingress. */
async function _block(directory,descriptor,identities,maximum){
  assert(descriptor&&basename(descriptor.file)===descriptor.file);assert(descriptor.byteLength>0&&descriptor.byteLength<=maximum);
  const file=resolve(directory,descriptor.file);assert.equal((await stat(file)).size,descriptor.byteLength);const bytes=await readFile(file);
  assert.equal(_sha(bytes),descriptor.sha256);assert.equal(crc32(bytes),descriptor.crc32);identities.push({file,bytes:bytes.length,sha256:_sha(bytes)});return bytes;
}
/** @private Parse only metadata/fixups/SOA counts; positions, normals and triangle strips are never CPU-decoded. */
function _page(bytes,pageIndex,dependencies,diskPayloadBytes){
  assert(bytes.length>=24);assert.equal(bytes.readUInt16LE(0),0x464e);
  const groups=bytes.readUInt16LE(2),parts=bytes.readUInt16LE(4),clusters=bytes.readUInt16LE(6),reconsider=bytes.readUInt16LE(8),parents=bytes.readUInt32LE(12),locations=bytes.readUInt32LE(16),indices=bytes.readUInt32LE(20);
  const partBase=24+groups*16,parentBase=partBase+parts*12,locationBase=parentBase+parents*10,reconsiderBase=locationBase+locations*4,indexBase=reconsiderBase+reconsider*2,data=indexBase+indices;
  assert(data+20<=bytes.length);assert.equal(bytes.length-data,diskPayloadBytes);assert.equal(bytes.readUInt32LE(data),clusters);
  const raw=data+20+clusters*40;assert(raw+16+clusters*128<=bytes.length);
  const page={pageIndex,dependencies,bulkBytes:bytes.length,diskPayloadBytes,fixupBytes:data,groups:[],parts:[],parents:[],reconsiderPages:[],clusters:[]};
  for(let i=0;i<parts;i++){const p=partBase+i*12,first=bytes.readUInt32LE(p+4),n=bytes.readUInt32LE(p+8);assert(first+n<=locations);const hierarchy=[];for(let j=0;j<n;j++){const value=bytes.readUInt32LE(locationBase+(first+j)*4);hierarchy.push({node:value>>>2,child:value&3});}page.parts.push({page:bytes.readUInt16LE(p),firstCluster:bytes[p+2],initialLeafCounter:bytes[p+3],hierarchy});}
  for(let i=0;i<parents;i++){const p=parentBase+i*10,n=bytes.readUInt16LE(p+6),first=bytes.readUInt16LE(p+8);assert(first+n<=indices);page.parents.push({page:bytes.readUInt16LE(p),partFixupPage:bytes.readUInt16LE(p+2),partFixupIndex:bytes.readUInt16LE(p+4),clusters:Array.from(bytes.subarray(indexBase+first,indexBase+first+n))});}
  for(let i=0;i<groups;i++){const p=24+i*16,firstPart=bytes.readUInt16LE(p+8),numParts=bytes.readUInt16LE(p+10),firstParent=bytes.readUInt16LE(p+12),numParents=bytes.readUInt16LE(p+14);assert(firstPart+numParts<=parts&&firstParent+numParents<=parents);page.groups.push({index:i,rangeKey:bytes.readUInt32LE(p),nativeFlags:bytes.readUInt32LE(p+4),firstPart,numParts,firstParent,numParents});}
  for(let i=0;i<reconsider;i++)page.reconsiderPages.push(bytes.readUInt16LE(reconsiderBase+i*2));
  for(let i=0;i<clusters;i++){
    // FPackedCluster is stored as four-word SOA lanes, not contiguous 128-byte structs.
    const word=j=>bytes.readUInt32LE(raw+16+Math.floor(j/4)*clusters*16+i*16+(j&3)*4);
    page.clusters.push({cluster:i,vertices:word(0)&16383,triangles:word(1)&255,flags:word(19)&15,lodWords:[word(8),word(9),word(10),word(11),word(15)]});
  }
  return page;
}

/** Inspect the actual hierarchy/group/parent contract for a finite canonical resource list.
 * @param {{rawDirectory:string,engineDirectory:string,resources:string[],maximumBlockBytes:number}} config Read-only canonical/source roots and a per-block allocation limit.
 * @returns {Promise<{engineCommit:string,sources:object[],inputs:object[],resources:object[]}>} Source-bound metadata, exact parent cluster maps and root coverage proof; not a running LOD implementation.
 * @throws {Error} For checksum/layout/reference mismatches or unsupported native source constants.
 */
export async function inspectNativeLodDirectory(config){
  assert(Array.isArray(config.resources)&&config.resources.length>0&&config.resources.length<=8);assert(Number.isSafeInteger(config.maximumBlockBytes)&&config.maximumBlockBytes>0&&config.maximumBlockBytes<=32*1024*1024);
  const sources=[];for(const file of ['Engine/Shaders/Shared/NaniteDefinitions.h','Engine/Shaders/Private/Nanite/NaniteDataDecode.ush','Engine/Shaders/Private/Nanite/NaniteClusterCulling.usf','Engine/Source/Runtime/Engine/Public/Rendering/NaniteResources.h','Engine/Source/Runtime/Engine/Internal/Nanite/NaniteFixupChunk.h','Engine/Source/Runtime/Engine/Private/Rendering/NaniteStreamingManager.cpp','Engine/Source/Developer/NaniteBuilder/Private/Encode/NaniteEncode.cpp']){const bytes=await readFile(resolve(config.engineDirectory,file));sources.push({file,sha256:_sha(bytes)});}
  const definitions=await readFile(resolve(config.engineDirectory,sources[0].file),'utf8');assert.match(definitions,/#define NANITE_MAX_CLUSTERS_PER_GROUP_BITS\s+9/);assert.match(definitions,/#define NANITE_HIERARCHY_ASSEMBLY_TRANSFORM_INDEX_BITS\s+16/);assert.match(definitions,/#define NANITE_MAX_GROUP_PARTS_BITS\s+5/);assert.match(definitions,/#define NANITE_ROOT_PAGE_GPU_SIZE_BITS\s+15/);assert.match(definitions,/#define NANITE_STREAMING_PAGE_GPU_SIZE_BITS\s+17/);
  const manifestBytes=await readFile(resolve(config.rawDirectory,'manifest.json')),manifest=JSON.parse(manifestBytes);assert.equal(manifest.engineCommit,engineCommit);assert.equal(manifest.prototypeVersion,2);
  const inputs=[{file:resolve(config.rawDirectory,'manifest.json'),bytes:manifestBytes.length,sha256:_sha(manifestBytes)}],blocks=new Map(manifest.blocks.map(b=>[b.id,b])),resources=[];
  for(const id of config.resources){
    assert(/^mesh\d+$/.test(id));const mesh=manifest.meshes.find(m=>m.root===id+'.root');assert(mesh?.nanite);
    const data={};for(const field of ['root','stream','HierarchyNodes','HierarchyRootOffsets','hierarchyRootReferences','PageStreamingStates','PageDependencies','PageRangeLookup'])data[field]=mesh[field]?await _block(config.rawDirectory,blocks.get(mesh[field]),inputs,config.maximumBlockBytes):Buffer.alloc(0);
    assert.equal(data.HierarchyNodes.length%240,0);assert.equal(data.HierarchyRootOffsets.length%4,0);assert.equal(data.hierarchyRootReferences.length%16,0);assert.equal(data.PageStreamingStates.length%20,0);assert.equal(data.PageDependencies.length%2,0);assert.equal(data.PageRangeLookup.length%4,0);
    const pageCount=data.PageStreamingStates.length/20,nodeCount=data.HierarchyNodes.length/240,lookup=[],hierarchy=[],roots=[],rootReferences=[],pages=[];
    for(let i=0;i<data.PageRangeLookup.length;i+=4)lookup.push(data.PageRangeLookup.readUInt32LE(i));
    for(let i=0;i<data.HierarchyRootOffsets.length;i+=4){const node=data.HierarchyRootOffsets.readUInt32LE(i);assert(node<nodeCount);roots.push(node);}
    for(let i=0;i<data.hierarchyRootReferences.length;i+=16){const ref={node:data.hierarchyRootReferences.readUInt32LE(i),child:data.hierarchyRootReferences.readUInt32LE(i+4),page:data.hierarchyRootReferences.readUInt32LE(i+8),cluster:data.hierarchyRootReferences.readUInt32LE(i+12)};assert(ref.node<nodeCount&&ref.child<4&&ref.page<mesh.numRootPages);rootReferences.push(ref);}
    for(let node=0;node<nodeCount;node++)for(let child=0;child<4;child++){
      const base=node*240,h=data.HierarchyNodes,m0=base+64+child*16,m1=base+128+child*16,m2=base+192+child*12,error=h.readUInt32LE(m0+12),range=h.readUInt32LE(m2),packed=h.readUInt32LE(m2+4),numChildren=(packed>>>16)&511,leaf=range!==0xffffffff,min=_half(error>>>16),max=_half(error&65535),childStart=h.readUInt32LE(m1+12);
      if(!leaf)assert(childStart<nodeCount);
      hierarchy.push({node,child,leaf,enabled:!leaf||range!==0||numChildren>0,rangeKey:range,numChildren,childStart,assembly:packed&65535,lodBounds:[h.readFloatLE(base+child*16),h.readFloatLE(base+child*16+4),h.readFloatLE(base+child*16+8),h.readFloatLE(base+child*16+12)],minLodError:_error(min),maxParentLodError:_error(max),initialFallback:(error&0x80000000)!==0,pages:leaf?readNativePageRange(range,lookup,pageCount):[]});
    }
    for(let page=0;page<pageCount;page++){const s=page*20,state=data.PageStreamingStates,start=state.readUInt32LE(s+12),n=state.readUInt16LE(s+16),offset=state.readUInt32LE(s),length=state.readUInt32LE(s+4),bulk=page<mesh.numRootPages?data.root:data.stream,deps=[];assert(offset+length<=bulk.length&&(start+n)*2<=data.PageDependencies.length);for(let i=0;i<n;i++)deps.push(data.PageDependencies.readUInt16LE((start+i)*2));pages.push(_page(bulk.subarray(offset,offset+length),page,deps,state.readUInt32LE(s+8)));}
    const groups=[];
    for(const page of pages)for(const group of page.groups){
      const parts=[],parents=[],coverage=readNativePageRange(group.rangeKey,lookup,pageCount);
      for(let i=group.firstPart;i<group.firstPart+group.numParts;i++){const part=page.parts[i];assert(part.page<pageCount&&coverage.includes(part.page)&&part.hierarchy.length>0);const slices=part.hierarchy.map(loc=>{assert(loc.node<nodeCount&&loc.child<4);return hierarchy[loc.node*4+loc.child];}),size=slices[0].numChildren;for(const slice of slices){assert(slice.leaf);assert.equal(slice.numChildren,size);assert.equal(slice.rangeKey,group.rangeKey);}assert(part.firstCluster+size<=pages[part.page].clusters.length);parts.push({...part,fixupPage:page.pageIndex,fixupIndex:i,numClusters:size});}
      for(let i=group.firstParent;i<group.firstParent+group.numParents;i++){const parent=page.parents[i];assert(parent.page<pageCount&&parent.partFixupPage<pageCount);const part=pages[parent.partFixupPage].parts[parent.partFixupIndex];assert(part);assert.equal(part.page,parent.page);assert(part.hierarchy.length>0);const location=part.hierarchy[0],size=hierarchy[location.node*4+location.child].numChildren;for(const c of parent.clusters)assert(c>=part.firstCluster&&c<part.firstCluster+size);parents.push({...parent,parentHierarchy:part.hierarchy,parentInitialLeafCounter:part.initialLeafCounter});}
      groups.push({fixupPage:page.pageIndex,...group,pages:coverage,parts,parents});
    }
    // Join ownership from native fixups rather than infer it from PageDependencies.
    for(const group of groups)for(const parent of group.parents){parent.parentGroups=groups.filter(g=>g.parts.some(p=>p.fixupPage===parent.partFixupPage&&p.fixupIndex===parent.partFixupIndex)).map(g=>({fixupPage:g.fixupPage,index:g.index}));assert.equal(parent.parentGroups.length,1);}
    const rootCut=[],oldRootLeafCut=[],fullCut=[];let vertices=0;
    for(const page of pages)for(const cluster of page.clusters){vertices+=cluster.vertices;const item={page:page.pageIndex,...cluster};if(page.pageIndex<mesh.numRootPages&&(cluster.flags&1)!==0)oldRootLeafCut.push(item);if(page.pageIndex<mesh.numRootPages&&(cluster.flags&9)===9)rootCut.push(item);if((cluster.flags&4)!==0)fullCut.push(item);}
    for(const c of rootCut){const owner=groups.filter(g=>g.parts.some(p=>p.page===c.page&&c.cluster>=p.firstCluster&&c.cluster<p.firstCluster+p.numClusters));assert.equal(owner.length,1);assert(owner[0].pages.every(p=>p<mesh.numRootPages));for(const part of owner[0].parts)for(const loc of part.hierarchy)assert(rootReferences.some(r=>r.node===loc.node&&r.child===loc.child&&r.page===part.page&&r.cluster===part.firstCluster));}
    // FPageStreamingState.PageSize is DISK payload (NaniteEncode.cpp), not transcoded GPU bytes.
    // Fixed-slot capacity is separately known from native constants; actual packed GPU-used bytes are not measured here.
    resources.push({id,pageCount,nodeCount,roots,rootReferences,hierarchy,groups,pages,rootCut,oldRootLeafCut,fullCut,memory:{nativeBulkBytes:pages.reduce((n,p)=>n+p.bulkBytes,0),diskPagePayloadBytes:pages.reduce((n,p)=>n+p.diskPayloadBytes,0),nativeFixedSlotCapacityBytes:mesh.numRootPages*32768+(pageCount-mesh.numRootPages)*131072,nativePackedGpuUsedBytes:null,expandedPositionNormalBytes:vertices*24,fullIndexBytes:fullCut.reduce((n,c)=>n+c.triangles*12,0),metadataBytes:data.HierarchyNodes.length+data.HierarchyRootOffsets.length+data.hierarchyRootReferences.length+data.PageStreamingStates.length+data.PageDependencies.length+data.PageRangeLookup.length}});
  }
  return {engineCommit,scope:'offline native metadata and fixed-cut ownership, not dynamic LOD/residency',sources,inputs,resources};
}

/** Read an explicit inspection config and preserve the source-bound report without overwriting evidence.
 * @param {string} configPath JSON with read-only roots, resources, allocation limit and outputFile.
 * @returns {Promise<void>} Writes one metadata report and prints compact parent/coverage totals.
 * @throws {Error} For invalid metadata or output already present.
 */
export async function main(configPath){const config=JSON.parse(await readFile(configPath,'utf8')),result=await inspectNativeLodDirectory(config);await writeFile(config.outputFile,JSON.stringify(result,null,2)+'\n',{flag:'wx'});process.stdout.write(JSON.stringify(result.resources.map(r=>({id:r.id,groups:r.groups.length,parentEdges:r.groups.reduce((n,g)=>n+g.parents.length,0),rootTriangles:r.rootCut.reduce((n,c)=>n+c.triangles,0),oldRootTriangles:r.oldRootLeafCut.reduce((n,c)=>n+c.triangles,0),fullTriangles:r.fullCut.reduce((n,c)=>n+c.triangles,0),memory:r.memory})))+'\n');}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main(resolve(process.argv[2]??'tools/nanite/interop/nativeLodDirectoryConfig.json'));
