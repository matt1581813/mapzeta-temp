// Compatibility for pages delivered without CPU-readable FPackedCluster records.
@group(0) @binding(0) var<storage,read> positions:array<f32>;
@group(0) @binding(1) var<storage,read> indices:array<u32>;
@group(0) @binding(2) var<storage,read> refs:array<vec2u>;
@group(0) @binding(3) var<storage,read> bins:array<u32>;
@group(0) @binding(4) var<storage,read_write> bounds:array<vec4f>;
@group(0) @binding(5) var<uniform> firstBin:u32;

@group(0) @binding(6) var<storage,read> history:array<u32>;
@compute @workgroup_size(64)
fn buildClusterBounds(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32) {
  let word=1u+3u*(firstBin+group.x);
  for(var i=lane; i<bins[word]; i+=64u) {
    let slot=bins[word+1u]+i;
    let ordinal=history[arrayLength(&history)/3u+slot];
    if(bounds[2u*ordinal].w!=0.0){continue;}
    let record=refs[slot];
    var lo=vec3f(3.4e38);
    var hi=-lo;
    for(var j=0u;j<(record.y&255u)*3u;j++) {
      let p=indices[record.x+j]*3u;
      let v=vec3f(positions[p],positions[p+1u],positions[p+2u]);
      lo=min(lo,v);
      hi=max(hi,v);
    }
    bounds[2u*ordinal]=vec4f(lo,1);
    bounds[2u*ordinal+1u]=vec4f(hi,0);
  }
}

