@group(1) @binding(0) var<uniform> composition:vec4f;
@group(2) @binding(0) var sceneColor:texture_2d<f32>;
@group(2) @binding(1) var cloudA:texture_2d<f32>;
@group(2) @binding(2) var cloudB:texture_2d<f32>;
@vertex fn displayVertexMain(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{
    return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0,1);
}
@fragment fn displayFragmentMain(@builtin(position) pos:vec4f)->@location(0) vec4f{
    let xy=vec2i(pos.xy);
    var cloud:vec4f;
    if(composition.y==0.){cloud=textureLoad(cloudA,xy,0);}else{cloud=textureLoad(cloudB,xy,0);}
    return vec4f(cloud.rgb*composition.x,cloud.a)+textureLoad(sceneColor,xy,0)*(1.-cloud.a);
}
