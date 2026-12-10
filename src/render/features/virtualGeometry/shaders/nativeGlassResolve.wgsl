struct GlassNode { next: u32, depth: f32, rg: u32, ba: u32 }
@group(0) @binding(0) var<storage,read> heads: array<u32>;
@group(0) @binding(1) var<storage,read> nodes: array<GlassNode>;
@group(0) @binding(2) var opaqueDepth: texture_depth_2d;

@vertex fn fullscreen(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  let xy = array<vec2f,3>(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
  return vec4f(xy[i],0,1);
}
fn over(front:vec4f, back:vec4f) -> vec4f { return front + (1.0-front.a)*back; }
// Nearest first in Reverse-Z. The last bucket absorbs the farthest pair above 32 layers.
@fragment fn resolveGlass(@builtin(position) pixel:vec4f) -> /*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let xy = vec2u(pixel.xy);
  var link = heads[xy.y * textureDimensions(opaqueDepth).x + xy.x];
  if (link == 0u) { discard; }
  var depths:array<f32,32>;
  var colors:array<vec4f,32>;
  var count=0u;
  while(link!=0u){
    let node=nodes[link-1u]; link=node.next;
    let ba=unpack2x16float(node.ba);
    let rgba=vec4f(vec3f(unpack2x16float(node.rg),ba.x)*ba.y,ba.y);
    var insert=count;
    while(insert>0u && node.depth>depths[insert-1u]) { insert--; }
    if(count==32u && insert==32u){ colors[31]=over(colors[31],rgba); continue; }
    var j=min(count,31u);
    let tail=colors[31];
    while(j>insert){ colors[j]=colors[j-1u]; depths[j]=depths[j-1u]; j--; }
    depths[insert]=node.depth; colors[insert]=rgba;
    if(count==32u){ colors[31]=over(colors[31],tail); } else { count++; }
  }
  var result=vec4f(0);
  for(var i=count;i>0u;i--){ result=over(colors[i-1u],result); }
  return /*TEMPORAL_RETURN_BEGIN*/result/*TEMPORAL_RETURN_END*/;
}
