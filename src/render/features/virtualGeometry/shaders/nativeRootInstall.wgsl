// UE 5.9 NaniteTranscode.usf independent position/normal streams and strip indices,
// commit 726c6b8ecaf688541ecab4dac2c4829a86afec84. Copyright Epic Games, Inc.
// Portable workgroup scan replaces wave intrinsics. Output is ordinary indexed geometry,
// NOT UE's packed resident page layout. No references/LOD/material decoding in this slice.
@group(0) @binding(0) var<storage,read> source:array<u32>;
@group(0) @binding(1) var<storage,read> p:array<u32>;
@group(0) @binding(2) var<storage,read_write> positions:array<f32>;
@group(0) @binding(3) var<storage,read_write> normals:array<f32>;
@group(0) @binding(4) var<storage,read_write> indices:array<u32>;
// 6 KiB at the WebGPU baseline; every lane participates, including unused vertices.
var<workgroup> positionScan:array<vec4i,256>;
var<workgroup> normalScan:array<vec2i,256>;

// Shared functions are supplied by NativeRootGeometry at preparation.
fn _p(index:u32)->u32 {return p[index];}
@compute @workgroup_size(256) fn main(@builtin(local_invocation_index) id:u32) {
  var pd=vec4i(0);var nd=vec2i(0);
  if(id<p[0]){
    for(var a=0u;a<3u;a++){pd[a]=delta(p[6],p[7],p[8],p[9],id*3u+a);}
    for(var a=0u;a<2u;a++){nd[a]=delta(p[10],p[11],p[12],p[13],id*2u+a);}
  }
  positionScan[id]=pd;normalScan[id]=nd;workgroupBarrier();
  for(var step=1u;step<256u;step<<=1u){
    var pp=vec4i(0);var np=vec2i(0);
    if(id>=step){pp=positionScan[id-step];np=normalScan[id-step];}
    // Read phase and write phase must be separated: no subgroup size assumption.
    workgroupBarrier();positionScan[id]+=pp;normalScan[id]+=np;workgroupBarrier();
  }
  if(id<p[0]){
    for(var a=0u;a<3u;a++){
      let bits=p[17u+a];let q=(positionScan[id][a]+i32((1u<<bits)>>1u))&i32((1u<<bits)-1u);
      positions[id*3u+a]=f32(bitcast<i32>(p[14u+a])+q)*exp2(-f32(bitcast<i32>(p[20])))*0.01;
    }
    let mask=(1u<<p[21])-1u;let xy=vec2f(vec2u(normalScan[id])&vec2u(mask))*(2.0/f32(mask))-1.0;
    var normal=vec3f(xy,1.0-abs(xy.x)-abs(xy.y));let t=clamp(-normal.z,0.0,1.0);
    normal.x+=select(t,-t,normal.x>=0.0);normal.y+=select(t,-t,normal.y>=0.0);normal=normalize(normal);
    for(var a=0u;a<3u;a++){normals[id*3u+a]=normal[a];}
  }
  if(id<p[1]){let triangle=strip(id);for(var a=0u;a<3u;a++){indices[id*3u+a]=triangle[a];}}
}
