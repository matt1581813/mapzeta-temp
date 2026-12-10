// Each row is one rigid glTF primitive in draw order, irrespective of shared vertex buffers.
struct Primitive { rect:vec4f, closest:f32, indexCount:u32, padding:vec2u }
struct IndexedArgs { count:u32, instances:u32, first:u32, base:i32, instance:u32 }
@group(0) @binding(1) var<storage,read> primitives:array<Primitive>;
@group(0) @binding(2) var<storage,read_write> args:array<IndexedArgs>;
@compute @workgroup_size(64)
fn maskPrimitives(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=arrayLength(&primitives)){return;}
  let p=primitives[id.x];
  args[id.x]=IndexedArgs(p.indexCount,select(1u,0u,fullyOccluded(p.rect,p.closest)),0u,0,0u);
}
