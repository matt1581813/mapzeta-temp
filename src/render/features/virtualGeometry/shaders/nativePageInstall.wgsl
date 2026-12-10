// UE5.9 native triangle pages -> ordinary indexed GPU geometry. Copyright Epic Games, Inc.
// Independent vertices and reference vertices are separate passes; no CPU vertex/normal/strip decode.
@group(0) @binding(0) var<storage,read> source:array<u32>;
@group(0) @binding(1) var<storage,read> p:array<u32>;
@group(0) @binding(2) var<storage,read_write> positions:array<f32>;
@group(0) @binding(3) var<storage,read_write> normals:array<f32>;
@group(0) @binding(4) var<storage,read_write> indices:array<u32>;
var<private> parameterBase:u32;
fn _p(index:u32)->u32 {return p[parameterBase+index];}
// 8KiB in total, without subgroup assumptions.
var<workgroup> positionScan:array<vec4i,256>;
var<workgroup> normalScan:array<vec2i,256>;
var<workgroup> referenceScan:array<u32,256>;
var<workgroup> nonReferenceToVertex:array<u32,256>;

@compute @workgroup_size(256) fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) id:u32) {
  parameterBase=group.x*64u;
  let nonrefs=_p(0u)-_p(25u);var isReference=0u;var pd=vec4i(0);var nd=vec2i(0);
  if(id<_p(0u)){isReference=(wordAt(_p(22u)+(id>>5u)*4u)>>(id&31u))&1u;}
  if(id<nonrefs){for(var a=0u;a<3u;a++){pd[a]=delta(_p(6u),_p(7u),_p(8u),_p(9u),id*3u+a);}for(var a=0u;a<2u;a++){nd[a]=delta(_p(10u),_p(11u),_p(12u),_p(13u),id*2u+a);}}
  positionScan[id]=pd;normalScan[id]=nd;referenceScan[id]=isReference;workgroupBarrier();
  for(var step=1u;step<256u;step<<=1u){
    var pp=vec4i(0);var np=vec2i(0);var rp=0u;
    if(id>=step){pp=positionScan[id-step];np=normalScan[id-step];rp=referenceScan[id-step];}
    workgroupBarrier();positionScan[id]+=pp;normalScan[id]+=np;referenceScan[id]+=rp;workgroupBarrier();
  }
  if(id<_p(0u)&&isReference==0u){nonReferenceToVertex[id-referenceScan[id]]=id;}workgroupBarrier();
  if(id<nonrefs){
    let destination=(_p(23u)+nonReferenceToVertex[id])*3u;
    for(var a=0u;a<3u;a++){
      let bits=_p(17u+a);let q=(positionScan[id][a]+i32((1u<<bits)>>1u))&i32((1u<<bits)-1u);
      positions[destination+a]=f32(bitcast<i32>(_p(14u+a))+q)*exp2(-f32(bitcast<i32>(_p(20u))))*.01;
    }
    let mask=(1u<<_p(21u))-1u;let xy=vec2f(vec2u(normalScan[id])&vec2u(mask))*(2.0/f32(mask))-1.0;
    var n=vec3f(xy,1.0-abs(xy.x)-abs(xy.y));let t=clamp(-n.z,0.0,1.0);n.x+=select(t,-t,n.x>=0.0);n.y+=select(t,-t,n.y>=0.0);n=normalize(n);
    for(var a=0u;a<3u;a++){normals[destination+a]=n[a];}
  }
  if(id<_p(1u)&&_p(24u)!=0xffffffffu){let triangle=strip(id)+vec3u(_p(23u));for(var a=0u;a<3u;a++){indices[_p(24u)+id*3u+a]=triangle[a];}}
}
@compute @workgroup_size(256) fn references(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) id:u32) {
  parameterBase=group.x*64u;
  if(id<_p(0u)&&((wordAt(_p(22u)+(id>>5u)*4u)>>(id&31u))&1u)!=0u){
    // Word38 is the installation's global base vertex (zero for legacy fixed closures).
    let destination=_p(23u)+id;let referenceVertex=p[_p(37u)+destination-_p(38u)];
    // Foreign BANK targets are copied by a separately bound dispatch in this same encoder.
    if(referenceVertex==0xffffffffu){return;}
    // The Resource address graph resolves every target to an independent vertex from the completed first pass.
    for(var a=0u;a<3u;a++){positions[destination*3u+a]=positions[referenceVertex*3u+a];normals[destination*3u+a]=normals[referenceVertex*3u+a];}
  }
}
