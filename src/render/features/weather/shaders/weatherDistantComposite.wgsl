struct AngularGrid { extent:vec4f }
@group(1) @binding(0) var<uniform> angular:AngularGrid;
@group(2) @binding(0) var segmentColor:texture_2d<f32>;
@group(2) @binding(1) var segmentDepth:texture_2d<f32>;
@vertex fn displayVertexMain(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
    let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);
}
struct IntegratedRay { @location(0) color:vec4f, @location(1) guide:vec4f }
@fragment fn displayFragmentMain(@builtin(position) p:vec4f)->IntegratedRay {
    let pixel=vec2i(p.xy);
    let limit=textureLoad(segmentDepth,pixel,0).gb;
    var color=vec4f(0.);var front=0.;
    for(var band=0;band<i32(angular.extent.y);band++){
        let coord=pixel+vec2i(0,band*i32(angular.extent.x));
        let layer=textureLoad(segmentColor,coord,0);
        if(front==0. && layer.a>.001){front=textureLoad(segmentDepth,coord,0).r/layer.a;}
        color+=(1.-color.a)*layer;
        if(color.a>.985){break;}
    }
    return IntegratedRay(color,vec4f(front*color.a,limit,0.));
}
