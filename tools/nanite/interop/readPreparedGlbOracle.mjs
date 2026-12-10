import assert from 'node:assert/strict';
import {open} from 'node:fs/promises';
import {createHash} from 'node:crypto';

/** Read one prepared source primitive, without loading a whole building GLB into memory.
 * The coordinate conversion matches UE GLTFCore/Private/GLTF/ConversionUtilities.h: (x,z,y), metres -> centimetres.
 * This source oracle is independent of Nanite transcode and the separately generated/simplified UE fallback mesh.
 * @param {string} source Absolute read-only original prepared GLB path.
 * @param {string} meshName Exact stable mesh name used by the UE import, e.g. MZMesh001730.
 * @returns {Promise<{positions:Buffer,tangents:Buffer,indices:Buffer,identity:{source:string,meshName:string,sourceBytes:number,jsonSHA256:string,ranges:Array<{accessor:number,offset:number,length:number,sha256:string}>,conversion:string}}>} UE-local streams and hashes of every read source range.
 * @throws {Error} Missing source identity or unsupported/nonfinite/unbounded accessor storage.
 */
export async function readPreparedGlbOracle(source,meshName){
  const file=await open(source,'r');
  try{
    const stat=await file.stat(),header=Buffer.alloc(20);await _read(file,header,0);assert.equal(header.readUInt32LE(0),0x46546c67);assert.equal(header.readUInt32LE(4),2);assert.equal(header.readUInt32LE(8),stat.size);assert.equal(header.readUInt32LE(16),0x4e4f534a);
    const jsonLength=header.readUInt32LE(12);assert.ok(jsonLength>0&&jsonLength<=32*1024*1024);const jsonBytes=Buffer.alloc(jsonLength);await _read(file,jsonBytes,20);const document=JSON.parse(jsonBytes.toString('utf8')),binHeader=Buffer.alloc(8);await _read(file,binHeader,20+jsonLength);assert.equal(binHeader.readUInt32LE(4),0x004e4942);const binStart=28+jsonLength;
    const matching=document.meshes.filter(x=>x.name===meshName);assert.equal(matching.length,1);assert.equal(matching[0].primitives.length,1);const primitive=matching[0].primitives[0];assert.equal(primitive.mode??4,4);
    const ranges=[];
    /** Read a finite, uncompressed source accessor and retain the exact source byte identity. */
    async function accessor(index,type){const a=document.accessors[index],v=document.bufferViews[a.bufferView],components=type==='VEC3'?3:1,componentBytes=a.componentType===5126||a.componentType===5125?4:a.componentType===5123?2:0;assert.equal(a.type,type);assert.equal(v.buffer,0);assert.equal(a.sparse,undefined);assert.ok(componentBytes>0);assert.ok(a.count>0&&a.count*components*componentBytes<=8*1024*1024);assert.equal(v.byteStride??components*componentBytes,components*componentBytes);const length=a.count*components*componentBytes,offset=binStart+(v.byteOffset??0)+(a.byteOffset??0);assert.ok(offset+length<=stat.size);const bytes=Buffer.alloc(length);await _read(file,bytes,offset);ranges.push({accessor:index,offset,length,sha256:createHash('sha256').update(bytes).digest('hex')});return {bytes,accessor:a};}
    const position=await accessor(primitive.attributes.POSITION,'VEC3'),normal=await accessor(primitive.attributes.NORMAL,'VEC3'),index=await accessor(primitive.indices,'SCALAR');assert.equal(position.accessor.componentType,5126);assert.equal(normal.accessor.componentType,5126);assert.equal(normal.accessor.count,position.accessor.count);assert.equal(index.accessor.count%3,0);
    const positions=Buffer.alloc(position.bytes.length),tangents=Buffer.alloc(position.accessor.count*8),indices=Buffer.alloc(index.accessor.count*4);
    for(let i=0;i<position.accessor.count;i++)for(let a=0;a<3;a++){const axis=[0,2,1][a],p=position.bytes.readFloatLE(i*12+axis*4),n=normal.bytes.readFloatLE(i*12+axis*4);assert.ok(Number.isFinite(p)&&Number.isFinite(n));positions.writeFloatLE(p*100,i*12+a*4);tangents.writeInt8(Math.max(-127,Math.min(127,Math.round(n*127))),i*8+4+a);}
    for(let i=0;i<index.accessor.count;i++){const value=index.accessor.componentType===5125?index.bytes.readUInt32LE(i*4):index.bytes.readUInt16LE(i*2);assert.ok(value<position.accessor.count);indices.writeUInt32LE(value,i*4);}
    return {positions,tangents,indices,identity:{source,meshName,sourceBytes:stat.size,jsonSHA256:createHash('sha256').update(jsonBytes).digest('hex'),ranges,conversion:'UE GLTF ConvertVec3(x,z,y); position metres -> cm; original winding; source normals -> SNORM8'}};
  }finally{await file.close();}
}
/** @private Reject truncated source reads without allocating a whole-file fallback buffer. */
async function _read(file,bytes,offset){const result=await file.read(bytes,0,bytes.length,offset);assert.equal(result.bytesRead,bytes.length);}
