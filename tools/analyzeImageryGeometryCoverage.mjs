import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

/** @private Hash actual retained bytes. @param {Uint8Array} bytes Source/evidence contents. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}

/** @private Bound the actual producer's Float32 UVs,including clamped skirts,for each original indexed triangle.
 * @param {{vertices:Float32Array,webMercatorT:Float32Array}} mesh Original Resource producer output,not a substitute mesh algorithm.
 * @param {Uint16Array} indices Original surface/skirt triangle sequence.
 * @returns {Float32Array} Per triangle min/max X,geographic Y and Mercator Y;only offline analysis.
 */
function _triangleBounds(mesh,indices){
  const bounds=new Float32Array(indices.length/3*6);
  for(let triangle=0;triangle<indices.length/3;triangle++){
    const offset=triangle*6;bounds.set([Infinity,-Infinity,Infinity,-Infinity,Infinity,-Infinity],offset);
    for(let corner=0;corner<3;corner++){
      const vertex=indices[triangle*3+corner],u=Math.max(0,Math.min(1,mesh.vertices[vertex*5+3])),v=Math.max(0,Math.min(1,mesh.vertices[vertex*5+4])),t=Math.max(0,Math.min(1,mesh.webMercatorT[vertex]));
      bounds[offset]=Math.min(bounds[offset],u);bounds[offset+1]=Math.max(bounds[offset+1],u);bounds[offset+2]=Math.min(bounds[offset+2],v);bounds[offset+3]=Math.max(bounds[offset+3],v);bounds[offset+4]=Math.min(bounds[offset+4],t);bounds[offset+5]=Math.max(bounds[offset+5],t);
    }
  }
  return bounds;
}

/** @private Count a counterfactual triangle subset using actual captured rectangle/coordinate words.
 * @param {Float32Array} bounds Original per-triangle UV bounds.
 * @param {Uint16Array} indices Actual producer topology.
 * @param {object[]} samples Captured native associations;actual.rectangle/useMercatorT are the GPU uniform values.
 * @param {boolean} oneRing Include all triangles sharing a vertex with an initial retained triangle.
 * @param {number} vertices Actual producer vertex count.
 * @returns {{triangles:number,mask:Uint8Array}} Offline ordered subset mask;not a validated GPU culling implementation.
 */
function _coverage(bounds,indices,samples,oneRing,vertices){
  const mask=new Uint8Array(indices.length/3);
  for(let triangle=0;triangle<mask.length;triangle++)for(const sample of samples){
    const base=triangle*6,y=base+(sample.actual.useMercatorT===0?2:4),r=sample.actual.rectangle;
    if(bounds[base+1]>=r[0]&&bounds[base]<=r[2]&&bounds[y+1]>=r[1]&&bounds[y]<=r[3]){mask[triangle]=1;break;}
  }
  if(oneRing){
    // Freeze the initial vertex set:one ring must not recursively grow to the complete connected mesh.
    const touched=new Uint8Array(vertices);for(let triangle=0;triangle<mask.length;triangle++)if(mask[triangle])for(let corner=0;corner<3;corner++)touched[indices[triangle*3+corner]]=1;
    for(let triangle=0;triangle<mask.length;triangle++)if(touched[indices[triangle*3]]||touched[indices[triangle*3+1]]||touched[indices[triangle*3+2]])mask[triangle]=1;
  }
  return {triangles:mask.reduce((sum,value)=>sum+value,0),mask};
}

/** Analyze a finite saved native association ledger against the actual ellipsoid producer and topology.
 * @param {string} configPath Captured stage,real producer/topology paths,radii and finite source/triangle bounds.
 * @returns {Promise<void>} Offline UV/index counts and source/runtime provenance;no GPU,network or product mutation.
 * @throws Missing/changed input,incompatible captured triangle count or exceeded finite bounds.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),bytes=await readFile(c.inputStage),metadata=JSON.parse(bytes.toString('utf8')).metadata;
  assert.ok(metadata.samples.length<=c.maximumSources);const output=resolve(c.outputDirectory),buildDirectory=resolve('.tmp/.build/imageryGeometryCoverage');await mkdir(output,{recursive:true});
  const built=await build({entryPoints:{mesh:c.producer,indices:c.topology},outdir:buildDirectory,bundle:true,platform:'node',format:'esm',target:'node22',outExtension:{'.js':'.mjs'},metafile:true,logLevel:'warning'});
  const producer=await import(pathToFileURL(resolve(buildDirectory,'mesh.mjs')).href),topology=await import(pathToFileURL(resolve(buildDirectory,'indices.mjs')).href),[level,x,y]=metadata.tileKey.split('/').map(Number),mesh=producer.createEllipsoidTerrainMesh({x,y,level,radii:c.radii}),indices=topology.createTerrainGridIndices(16);
  assert.equal(indices.length,metadata.geometry.indexCount);assert.ok(indices.length/3<=c.maximumTriangles);const bounds=_triangleBounds(mesh,indices),groups=new Map();
  for(const sample of metadata.samples){const rows=groups.get(sample.draw)??[];rows.push(sample);groups.set(sample.draw,rows);}
  const report={recordedAt:new Date().toISOString(),scope:'Offline reconstructed ordinary ellipsoid geometry plus saved actual native associations;no renderer/GPU or performance acceptance',input:{path:c.inputStage,sha256:_sha(bytes)},tile:metadata.tileKey,vertices:mesh.vertices.length/5,trianglesPerDraw:indices.length/3,nativeDraws:groups.size,modes:[],qualification:['Index count agrees with the saved native1710,not a GPU geometry byte fingerprint;fill/other geometries are not covered.','UV bounding boxes and one-ring are counterfactual analyses,not proof of floating interpolation,implicit derivatives or visible pixel equality.','Counts do not predict screen fragment area,GPU time,FPS,GC or initialization cost.','Any future product subset needs raw/temporal attachment contracts,actual quality/lifecycle tests and a distinct frozen budget.']};
  for(const oneRing of [false,true]){
    const unique=new Map(),rows=[];let triangles=0;
    for(const [draw,samples]of groups){const result=_coverage(bounds,indices,samples,oneRing,mesh.vertices.length/5),maskKey=Buffer.from(result.mask).toString('hex');triangles+=result.triangles;if(!unique.has(maskKey))unique.set(maskKey,result.triangles);rows.push({draw,associations:samples.length,triangles:result.triangles});}
    const original=indices.length/3*groups.size,variants=[...unique.values()].filter(count=>count!==indices.length/3),large=[metadata.samples.slice(0,256),metadata.samples.slice(256)].map(samples=>_coverage(bounds,indices,samples,oneRing,mesh.vertices.length/5).triangles);
    report.modes.push({mode:oneRing?'bbox_plus_one_vertex_ring':'bbox',baselineTriangles:original,retainedTriangles:triangles,reductionFraction:(original-triangles)/original,uniqueMasks:unique.size,partialBufferVariants:variants.length,hypotheticalSharedUint16IndexBytes:variants.reduce((sum,count)=>sum+count*3*2,0),fullDraws:rows.filter(row=>row.triangles===indices.length/3).length,large256plus44Counts:large,rows});
  }
  const sourceManifest=[];for(const path of [...Object.keys(built.metafile.inputs),configPath,'tools/analyzeImageryGeometryCoverage.mjs'])sourceManifest.push({path,sha256:_sha(await readFile(path))});
  for(const path of Object.keys(built.metafile.outputs)){const destination=resolve(output,path.endsWith('mesh.mjs')?'meshProducer.mjs':'topologyProducer.mjs');await copyFile(path,destination);sourceManifest.push({path:destination,sha256:_sha(await readFile(destination))});}
  await writeFile(output+'/sourceManifest.json',JSON.stringify({inputs:sourceManifest,metafile:built.metafile},null,2)+'\n');await writeFile(output+'/results.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({...report,modes:report.modes.map(row=>({...row,rows:undefined}))},null,2));
}

if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{await main(process.argv[2]??'tools/imageryGeometryCoverageConfig.json');}catch(error){console.error(error);process.exitCode=1;}}
