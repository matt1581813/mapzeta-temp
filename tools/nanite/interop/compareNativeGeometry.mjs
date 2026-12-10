import assert from 'node:assert/strict';

/** Compare actual GPU output with independently sourced position/normal/index streams.
 * @param {{positions:number[],normals:number[],indices:number[]}} decoded Saved original GPU readback, including unselected installation vertices.
 * @param {Buffer} positions Independent float32 XYZ in UE centimetres.
 * @param {Buffer} tangents Independent normal XYZ as SNORM8 at bytes4..6 of each 8-byte vertex record.
 * @param {Buffer} indices Independent uint32 oriented triangle indices.
 * @returns {{installedVertices:number,selectedVertices:number,triangles:number,maximumPositionError:number,minimumNormalDot:number,directedPositionTriangleMultisetEqual:boolean}} Numerical errors and equality of selected oriented geometry.
 * @throws {Error} An unmatched corner, invalid output, normal error, or triangle mismatch. Large failed graphs are never printed.
 */
export function compareNativeGeometry(decoded,positions,tangents,indices){
  const points=Array.from(new Float32Array(positions.buffer,positions.byteOffset,positions.length/4),x=>x*.01),normals=[],grid=new Map(),cell=.000625;
  for(let v=0;v<points.length/3;v++){
    for(let a=0;a<3;a++)normals.push(Math.max(-1,tangents.readInt8(v*8+4+a)/127));
    const key=[0,1,2].map(a=>Math.round(points[v*3+a]/cell)).join(','),list=grid.get(key)??[];list.push(v);grid.set(key,list);
  }
  const used=new Set(decoded.indices),mapping=new Map();let maxError=0,minDot=1;
  for(const v of used){
    assert.ok(Number.isInteger(v)&&v>=0&&v<decoded.positions.length/3,`GPU index ${v} out of range.`);
    const q=[0,1,2].map(a=>Math.round(decoded.positions[v*3+a]/cell));let matched=-1,best=Infinity,bestDot=-1;
    for(let x=-1;x<=1;x++)for(let y=-1;y<=1;y++)for(let z=-1;z<=1;z++)for(const r of grid.get([q[0]+x,q[1]+y,q[2]+z].join(','))??[]){
      let error=0,dot=0,norm=0;for(let a=0;a<3;a++){error=Math.max(error,Math.abs(decoded.positions[v*3+a]-points[r*3+a]));dot+=decoded.normals[v*3+a]*normals[r*3+a];norm+=normals[r*3+a]**2;}dot/=Math.sqrt(norm);
      if(error<=.00063&&dot>=.999&&(error<best||(error===best&&dot>bestDot))){matched=r;best=error;bestDot=dot;}
    }
    assert.notEqual(matched,-1,`Unmatched selected GPU vertex ${v}: ${decoded.positions.slice(v*3,v*3+3)} / ${decoded.normals.slice(v*3,v*3+3)}`);mapping.set(v,matched);maxError=Math.max(maxError,best);minDot=Math.min(minDot,bestDot);
  }
  for(let i=0;i<decoded.normals.length;i+=3){let length=0;for(let a=0;a<3;a++){assert.ok(Number.isFinite(decoded.positions[i+a]));length+=decoded.normals[i+a]**2;}assert.ok(Math.abs(length-1)<.001,`Uninstalled/invalid native normal at vertex ${i/3}: ${length}`);}
  /** Canonicalize cyclic rotation only; reversed triangle winding stays a different key. */
  const key=ids=>{const p=ids.map(v=>points.slice(v*3,v*3+3).map(x=>x.toFixed(5)).join(','));return [p.join('|'),[p[1],p[2],p[0]].join('|'),[p[2],p[0],p[1]].join('|')].sort()[0];};
  const expected=[],actual=[];for(let i=0;i<indices.length;i+=12)expected.push(key([indices.readUInt32LE(i),indices.readUInt32LE(i+4),indices.readUInt32LE(i+8)]));for(let i=0;i<decoded.indices.length;i+=3)actual.push(key(decoded.indices.slice(i,i+3).map(v=>mapping.get(v))));
  expected.sort();actual.sort();assert.equal(actual.length,expected.length);
  // A failed comparison reports just its first difference, not two huge object graphs that can exhaust Node memory.
  for(let i=0;i<expected.length;i++)if(actual[i]!==expected[i])throw new Error(`Directed triangle mismatch ${i}: ${actual[i]} vs ${expected[i]}`);
  return {installedVertices:decoded.positions.length/3,selectedVertices:used.size,triangles:actual.length,maximumPositionError:maxError,minimumNormalDot:minDot,directedPositionTriangleMultisetEqual:true};
}
