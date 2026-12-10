// Deterministic physical-BANK compaction. No CPU readback is needed to issue the next draw.
struct CompactParameters { geometryBank: u32, components: u32, totalComponents: u32, clusters: u32 }
@group(0) @binding(0) var<uniform> compactParameters: CompactParameters;
@group(0) @binding(1) var<storage, read> selectedArguments: array<u32>;
@group(0) @binding(2) var<storage, read> mapping: array<u32>;
@group(0) @binding(3) var<storage, read_write> localOffsets: array<u32>;
@group(0) @binding(4) var<storage, read_write> compactArguments: array<u32>;
@group(0) @binding(5) var<storage, read> sourceIndices: array<u32>;
@group(0) @binding(6) var<storage, read_write> compactIndices: array<u32>;
@group(0) @binding(7) var<storage, read> residentTiles: array<u32>;
var<workgroup> scanWords: array<u32,64>;
var<workgroup> compactRecord: vec4u;
var<workgroup> componentPrefixes: array<u32,256>;

@compute @workgroup_size(64)
fn countRanges(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) work:vec3u) {
  // One independent 64-cluster tile per workgroup; large components no longer serialize all their tiles.
  let tile = residentTiles[work.x];
  let record = 4u + compactParameters.components * 4u + compactParameters.clusters * 4u + tile * 4u;
  if (lane==0u) { compactRecord=vec4u(mapping[record],mapping[record+1u],mapping[record+2u],0u); }
  let recordData=workgroupUniformLoad(&compactRecord);
  let first = recordData.y;
  let count = recordData.z;
  let clusterTable = 4u + compactParameters.components * 4u;
    let cluster = first+lane;
    var indexCount=0u;
    if (lane<count) {
      let base=clusterTable+cluster*4u;
      let argument=mapping[base];
      if (mapping[base+1u]==compactParameters.geometryBank && selectedArguments[argument+1u]!=0u) {
        indexCount=selectedArguments[argument];
      }
    }
    scanWords[lane]=indexCount;
    workgroupBarrier();
    for(var step=1u;step<64u;step*=2u) {
      var addend=0u;
      if(lane>=step) { addend=scanWords[lane-step]; }
      workgroupBarrier();
      scanWords[lane]+=addend;
      workgroupBarrier();
    }
    if(lane<count) { localOffsets[cluster]=scanWords[lane]-indexCount; }
    if(lane==63u) { localOffsets[compactParameters.clusters+tile]=scanWords[63]; }
}

@compute @workgroup_size(64)
fn prefixTiles(@builtin(global_invocation_id) invocation:vec3u) {
  let local=invocation.x;
  if(local>=compactParameters.components) { return; }
  let record=4u+local*4u;
  let component=mapping[record];
  let tiles=(mapping[record+2u]+63u)/64u;
  let first=mapping[record+3u];
  var total=0u;
  for(var tile=0u;tile<tiles;tile++) {
    let address=compactParameters.clusters+first+tile;
    let count=localOffsets[address];
    localOffsets[address]=total;
    total+=count;
  }
    compactArguments[component*5u]=total;
    compactArguments[component*5u+1u]=select(0u,1u,total!=0u);
    compactArguments[component*5u+3u]=0u;
    compactArguments[component*5u+4u]=0u;
}

@compute @workgroup_size(256)
fn prefixRanges(@builtin(local_invocation_index) lane:u32) {
  // Preserve exact component order with a parallel scan; one invocation used to serialize every component's storage access.
  // Every lane keeps the same carry between blocks, including the final partially filled block.
  var carry=0u;
  for(var first=0u;first<compactParameters.totalComponents;first+=256u) {
    let component=first+lane;
    var count=0u;
    if(component<compactParameters.totalComponents) { count=compactArguments[component*5u]; }
    componentPrefixes[lane]=count;
    workgroupBarrier();
    for(var step=1u;step<256u;step*=2u) {
      var addend=0u;
      if(lane>=step) { addend=componentPrefixes[lane-step]; }
      workgroupBarrier();
      componentPrefixes[lane]+=addend;
      workgroupBarrier();
    }
    if(component<compactParameters.totalComponents) {
      compactArguments[component*5u+2u]=carry+componentPrefixes[lane]-count;
    }
    carry+=componentPrefixes[255u];
    workgroupBarrier();
  }
}

@compute @workgroup_size(64)
fn copyRanges(@builtin(workgroup_id) work:vec3u,@builtin(local_invocation_index) lane:u32) {
  let tile = residentTiles[work.x];
  let record = 4u + compactParameters.components * 4u + compactParameters.clusters * 4u + tile * 4u;
  if(lane>=mapping[record+2u]) { return; }
  let cluster=mapping[record+1u]+lane;
  let base=4u+compactParameters.components*4u+cluster*4u;
  if(mapping[base+1u]!=compactParameters.geometryBank) { return; }
  let argument=mapping[base];
  if(selectedArguments[argument+1u]==0u) { return; }
  let component=mapping[base+2u];
  let destination=compactArguments[component*5u+2u]+localOffsets[cluster]+localOffsets[compactParameters.clusters+mapping[base+3u]];
  let first=selectedArguments[argument+2u];
  for(var index=0u;index<selectedArguments[argument];index++) {
    compactIndices[destination+index]=sourceIndices[first+index];
  }
}
