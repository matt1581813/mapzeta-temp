struct Parameters { extent:vec4u, outputRange:vec4u }
// The exact144/12320-byte ABI is substituted once at diagnostic creation,never in a frame.
struct Source { words:array<vec4u,/*VECTOR_COUNT*/> }
@group(0) @binding(0) var<uniform> source:Source;
@group(0) @binding(1) var<uniform> parameters:Parameters;
@group(0) @binding(2) var<storage,read_write> output:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) position:vec3u) {
  if(position.x>=parameters.outputRange.y){return;}
  output[parameters.outputRange.x+position.x]=source.words[position.x/4u][position.x%4u];
}
