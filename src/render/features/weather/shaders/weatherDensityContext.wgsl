@group(2) @binding(20) var densityOut:texture_storage_3d<rgba16float,write>;
// Each invocation integrates a single vertical column from its top, so no inter-workgroup prefix sum is needed.
@compute @workgroup_size(8,8)
fn buildWeatherDensity(@builtin(global_invocation_id) id:vec3u){
    let size=textureDimensions(densityOut);
    if(any(id.xy>=size.xy)){return;}
    let inv=1./vec2f(size.xy);
    let q=(vec2f(id.xy)+.5)*inv*2.-1.;
    let dz=(slabCeiling()-contextFloor())/f32(size.z);
    var column=0.;
    for(var z=i32(size.z)-1;z>=0;z--){
        let h=contextFloor()+(f32(z)+.5)*dz;
        // Match Teacher's two opposed voxel samples to estimate optical depth across the expanding footprint.
        let shift=vec2f(.42,select(.42,-.42,(z%2)==0))*inv;
        let a=weatherField(atAltitude(expandHorizontal(q+shift),h+.21*dz),h+.21*dz,false);
        let b=weatherField(atAltitude(expandHorizontal(q-shift),h-.21*dz),h-.21*dz,false);
        let medium=.5*(a.medium+b.medium);
        let sigma=medium.x+medium.y;
        let indicators=vec2f(medium.x/max(sigma,1.e-8),.5*(a.indicators.y+b.indicators.y));
        textureStore(densityOut,vec3i(vec2i(id.xy),z),vec4f(sigma*1000.,column+.5*sigma*dz,indicators));
        column+=sigma*dz;
    }
}
