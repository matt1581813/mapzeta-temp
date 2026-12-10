struct Parameters { extent:vec4u, outputRange:vec4u }
@group(0) @binding(0) var source:texture_2d_array<f32>;
@group(0) @binding(1) var<uniform> parameters:Parameters;
@group(0) @binding(2) var<storage,read_write> output:array<u32>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) position:vec3u) {
  if(position.x>=parameters.extent.x||position.y>=parameters.extent.y){return;}
  let color=textureLoad(source,vec2i(position.xy),i32(parameters.extent.w),i32(parameters.extent.z));
  output[parameters.outputRange.x+position.y*parameters.extent.x+position.x]=pack4x8unorm(color);
}
