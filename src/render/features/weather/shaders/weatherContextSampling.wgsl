@group(2) @binding(4) var densityContext:texture_3d<f32>;
fn coarse(p:vec3f,h:f32)->vec4f {
    let uv=contextUv(p,h);
    if(uv.z>=1.){return vec4f(0.);}
    return textureSampleLevel(densityContext,contextSampler,uv,0.);
}
fn probe(p:vec3f,d:vec3f,s:f32)->vec4f{
    let q=p+d*s;
    return coarse(q,heightOf(q));
}
struct LightingTargets { tau:f32, sunOrders:vec4f, skyVis:vec3f }
