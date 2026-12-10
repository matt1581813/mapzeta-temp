struct WeatherShadowProducer {
    matrices:array<mat4x4f,8>,originHigh:array<vec4f,8>,originLow:array<vec4f,8>,
    residualU:array<vec4f,8>,residualV:array<vec4f,8>,dispatch:vec4f,
}
@group(3) @binding(2) var<uniform> producer:WeatherShadowProducer;
@group(2) @binding(4) var weatherShadowDensity:texture_3d<f32>;
@group(2) @binding(11) var shadowOut:texture_storage_3d<rgba32float,write>;
@compute @workgroup_size(8,8)
fn cloudShadowMain(@builtin(global_invocation_id) id:vec3u){
    let count=u32(producer.dispatch.y);
    let source=id.z/count;
    if(any(id.xy>=vec2u(u32(producer.dispatch.x)))||source>=2u||(u32(producer.dispatch.z)&(1u<<source))==0u){return;}
    let idx=source*4u+id.z%count;
    let xy=(vec2f(id.xy)+.5)/producer.dispatch.x*2.-1.;
    let plane=(producer.originHigh[idx].xyz-v.anchorHigh.xyz*v.mapping.xyz)
       +(producer.originLow[idx].xyz-v.anchorLow.xyz*v.mapping.xyz)
       +producer.matrices[idx][0].xyz*xy.x+producer.matrices[idx][1].xyz*xy.y
       +producer.residualU[idx].xyz*xy.x+producer.residualV[idx].xyz*xy.y;
    let origin=toChart(plane);
    let d=-select(v.sun.xyz,v.spare.xyz,source==1u);
    let top=shell(origin,d,slabCeiling());
    let bottom=shell(origin,d,contextFloor());
    let end=select(top.y,bottom.x,bottom.x>=top.x);
    let extent=max(0.,end-top.x);
    var front=extent;var tau=0.;var occupied=0.;
    let step=extent/12.;
    let dim=vec3i(textureDimensions(weatherShadowDensity));
    if(top.x>=0.&&step>0.){
      for(var i=0;i<12;i++){
        let t=(f32(i)+.5)*step;
        let p=origin+d*(top.x+t);
        let uv=contextUv(p,heightOf(p));
        let sigma=textureLoad(weatherShadowDensity,clamp(vec3i(uv*vec3f(dim)),vec3i(0),dim-1),0).r*.001;
        if(sigma>1.e-6){front=min(front,t);occupied+=step;tau+=sigma*step;}
      }
    }
    textureStore(shadowOut,id,vec4f(front,tau/max(occupied,1.),tau,0.));
}
