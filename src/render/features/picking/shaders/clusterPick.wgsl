@group(3) @binding(0) var<uniform> pickToken:u32;
struct PickVertex { @builtin(position) position:vec4f, @location(0) @interpolate(flat) id:vec4u }
@vertex fn pickCluster(@builtin(instance_index) instance:u32, @builtin(vertex_index) vertex:u32) -> PickVertex {
  let clusterDraw = clusterReference(instance,vertex);
  let corner = vertex & 511u;
  if (corner >= (clusterDraw.y & 255u)*3u) {return PickVertex(vec4f(2,0,0,1),vec4u(0));}
  let component = (clusterDraw.y & 0x7fffffffu)>>8u;
  let placement = placements[component];
  if (placement.projection.y != 0u && placement.color.a <= 0.0) {return PickVertex(vec4f(2,0,0,1),vec4u(0));}
  let first = clusterDraw.x + corner - corner%3u;
  return PickVertex(clusterClip(placement,clusterPosition(clusterDraw.x,corner)),vec4u(pickToken,component,first,indices[first]));
}
@fragment fn pickFragment(v:PickVertex) -> @location(0) vec4u {return v.id;}
