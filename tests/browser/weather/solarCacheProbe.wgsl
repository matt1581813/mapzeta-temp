struct ProbeRecord { skySigma:vec4f, sun:vec4f, sunWithMicro:vec4f }
@group(1) @binding(0) var<storage,read_write> measurements:array<ProbeRecord>;
@compute @workgroup_size(64) fn samplePredictions(@builtin(global_invocation_id) id:vec3u){
    let index=id.x;
    if(index>=32000u){return;}
    let cell=vec3f(f32(index%40u),f32((index/40u)%40u),f32(index/1600u))+.5;
    let anchor=select(vec2f(-6100.,-3300.),vec2f(-18000.,1000.),v.source.w>4.9);
    let plane=anchor+(cell.xy/40.-.5)*28000.;
    let normal=normalize(vec3f(1.,plane/6371000.));
    let h=mix(v.source.x,v.source.y,cell.z/20.);
    let xy=(v.up.w+h)*vec2f(dot(normal,v.east.xyz),dot(normal,v.north.xyz));
    let p=atAltitude(xy,h);
    let m=weatherField(p,h,true);
    measurements[index]=observeLighting(p,h,m);
}
