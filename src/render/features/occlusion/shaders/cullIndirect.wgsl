struct Bounds { rect:vec4f, closest:f32 }
@group(0) @binding(1) var<uniform> bounds:Bounds;
@group(0) @binding(2) var<storage,read> source:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> result:array<vec4u>;
var<workgroup> hidden:u32;

// Every record in this batch belongs to the same spatial bound. Keep the selected cut intact.
@compute @workgroup_size(64)
fn maskDraws(@builtin(local_invocation_index) lane:u32) {
  if(lane==0u){hidden=u32(fullyOccluded(bounds.rect,bounds.closest));}
  workgroupBarrier();
  for(var i=lane;i<arrayLength(&source);i+=64u){
    var args=source[i];
    if(hidden!=0u){args.y=0u;}
    result[i]=args;
  }
}

