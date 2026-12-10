@group(0) @binding(1) var<storage,read_write> parents:array<vec4f>;
@group(0) @binding(2) var<storage,read> placements:array<Placement>;
@group(0) @binding(3) var<storage,read> projections:array<mat4x4f>;
@group(0) @binding(4) var<uniform> view:View;
var<workgroup> anyOpen:atomic<u32>;
@compute @workgroup_size(64)
fn classifyPages(@builtin(local_invocation_index) lane:u32){
  let end=arrayLength(&parents)-2u;
  for(var i=2u*lane;i<end;i+=128u){
    let lo=parents[i]; let hi=parents[i+1u];
    if(hi.w<0.0){atomicStore(&anyOpen,1u);continue;}
    if(lo.w==0.0){continue;}
    let hidden=boxHidden(lo.xyz,hi.xyz,placements[u32(hi.w)]);
    parents[i].w=select(1.0,-1.0,hidden);
    if(!hidden){atomicStore(&anyOpen,1u);}
  }
  workgroupBarrier();
  if(lane==0u){parents[end].w=select(-1.0,1.0,atomicLoad(&anyOpen)!=0u);}
}
