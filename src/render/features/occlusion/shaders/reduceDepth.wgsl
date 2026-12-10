// The first kernel reads native depth. Later levels read a single mip of R32Float.
@group(0) @binding(0) var source: /*SOURCE_TYPE*/texture_depth_2d;
@group(0) @binding(1) var result: texture_storage_2d<r32float,write>;

@compute @workgroup_size(8,8)
fn reduceDepth(@builtin(global_invocation_id) id:vec3u) {
  let dst=textureDimensions(result);
  if(any(id.xy>=dst)){return;}
  let src=textureDimensions(source);
  // Include both neighbors wherever an odd-sized child crosses a parent boundary.
  let first=id.xy*src/dst;
  let end=((id.xy+1u)*src+dst-1u)/dst;
  var farthest=1.0;
  for(var y=first.y;y<end.y;y++){for(var x=first.x;x<end.x;x++){
    farthest=min(farthest,textureLoad(source,vec2u(x,y),0)/*SOURCE_CHANNEL*/);
  }}
  textureStore(result,id.xy,vec4f(farthest));
}

