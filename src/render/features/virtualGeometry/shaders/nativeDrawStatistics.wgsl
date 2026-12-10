// One workgroup per recorded indirect bin. The low eight bits give the actual triangle count.
@group(0) @binding(0) var<storage,read> bins:array<u32>;
@group(0) @binding(1) var<storage,read> selectedArgs:array<vec4u>;
@group(0) @binding(2) var<storage,read> selectedRefs:array<vec2u>;
@group(0) @binding(3) var<storage,read> opaqueArgs:array<vec4u>;
@group(0) @binding(4) var<storage,read> opaqueRefs:array<vec2u>;
@group(0) @binding(5) var<storage,read> glassArgs:array<vec4u>;
@group(0) @binding(6) var<storage,read_write> totals:array<atomic<u32>>;
@group(0) @binding(7) var<uniform> stride:u32;

fn addCount(field:u32,value:u32){
  if(value!=0u){
    let before=atomicAdd(&totals[field*2u],value);
    if(before>0xffffffffu-value){atomicAdd(&totals[field*2u+1u],1u);}
  }
}
@compute @workgroup_size(64)
fn countDrawn(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let bin=group.x;
  let selected=selectedArgs[bin].y;
  if(selected==0u){return;}
  let glass=bin%stride>=15u;
  let field=select(0u,4u,glass);
  var drawn=opaqueArgs[bin].y;
  if(glass){drawn=glassArgs[bin].y;}
  else if(arrayLength(&opaqueArgs)>arrayLength(&selectedArgs)){
    drawn+=opaqueArgs[arrayLength(&selectedArgs)+bin].y;
  }
  let base=bins[2u+3u*bin];
  var inputTriangles=0u;
  var drawnTriangles=0u;
  for(var i=lane;i<selected;i+=64u){
    let n=selectedRefs[base+i].y&255u;
    inputTriangles+=n;
    if(i<drawn){
      if(glass){drawnTriangles+=n;}else{drawnTriangles+=opaqueRefs[base+i].y&255u;}
    }
  }
  if(lane==0u){addCount(field,selected);addCount(field+2u,drawn);}
  addCount(field+1u,inputTriangles);addCount(field+3u,drawnTriangles);
}

