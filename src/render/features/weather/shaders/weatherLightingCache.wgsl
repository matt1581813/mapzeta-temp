@group(2) @binding(20) var sunOut:texture_storage_3d<rgba16float,write>;
@group(2) @binding(21) var skyOut:texture_storage_3d<rgba16float,write>;
@compute @workgroup_size(8,8,1)
fn buildWeatherLighting(@builtin(global_invocation_id) tid:vec3u){
    let size=textureDimensions(sunOut);
    let id=tid+vec3u(0,u32(fract(v.grid.z)*f32(size.y)),u32(v.grid.z));
    let c=textureLoad(densityContext,id,0);
    var sun=vec4f(0.);
    let uv=(vec3f(id)+.5)/vec3f(size);
    let h=mix(contextFloor(),slabCeiling(),uv.z);
    let p=atAltitude(expandHorizontal(uv.xy*2.-1.),h);
    var sky=vec4f(0.);
    if(c.r>1.e-4){
        let prediction=studentLightingTargets(p,h,c.r*.001*vec2f(c.b,1.-c.b));
        sun=prediction.sunOrders;
        sky=vec4f(prediction.skyVis,1.);
    }
    textureStore(sunOut,id,sun);
    textureStore(skyOut,id,sky);
}
