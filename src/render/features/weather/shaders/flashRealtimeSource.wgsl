fn sampleFlashSource(p:vec3f,rd:vec3f,m:vec3f,uv:vec3f)->vec3f{
    let cached=textureSampleLevel(scatterField,contextSampler,uv,0.).rgb;
    // Inverse-square emission changes faster than a field cell beside small return-stroke nodes.
    // Shade these short segments at their actual positions; the broad glow stays spatially amortized.
    var separation2=1e9;
    for(var i=0u;i<flash.counts.y;i++){
        let node=flash.nodes[i];
        let delta=node.positionPower.xyz-p;
        separation2=min(separation2,dot(delta,delta));
    }
    if(separation2>=1440000.){return cached;}
    let direct=volumeFlash(p,rd,m.xy,m.z)/max(1.e-10,dot(m,vec3f(1.)));
    return mix(direct,cached,smoothstep(360000.,1440000.,separation2));
}
