@group(2) @binding(2) var cloudSkyIrradiance:texture_2d<f32>;
struct CloudSplitLight {direct:vec3f,indirect:vec3f}
fn cloudSkyUnitResponse(height:f32,mu:f32)->vec3f {
 return cloudAirBilinear(cloudSkyIrradiance,vec2f(mu*.5+.5,sqrt(max(0.0,height/(atmosphere.radii.y-atmosphere.radii.x)))));
}
fn cloudSplitOneLight(position:vec3f,height:f32,normal:vec3f,scalar:bool,light:vec4f,color:vec4f)->CloudSplitLight {
 let radial=normalize(position);let mu=dot(radial,light.xyz);
 let solar=color.w>.5;
 let direct=select(vec3f(1),cloudAirLightT(position,height,light.xyz),solar)*color.rgb*light.w*select(max(0.0,dot(normal,light.xyz)),1.0,scalar);
 // This is the fork's 2pi*E_sky ambient heuristic, not physical scalar fluence.
 // Its later ambient 1/(4pi) factor is applied once by the cloud marcher.
 // Ground-facing normals use irradiance with the original tilt approximation.
 let factor=select((dot(normal,radial)+1.0)*.5,2.0*ATM_PI,scalar);
 let sky=select(vec3f(0),cloudSkyUnitResponse(height,mu),solar)*color.rgb*light.w*factor;
 return CloudSplitLight(direct,sky);
}
fn cloudSplitLight(position:vec3f,height:f32,normal:vec3f,scalar:bool)->CloudSplitLight {
 let a=cloudSplitOneLight(position,height,normal,scalar,atmosphere.sunDirectionLux,atmosphere.sunColor);
 let b=cloudSplitOneLight(position,height,normal,scalar,atmosphere.moonDirectionLux,atmosphere.moonColor);
 return CloudSplitLight(a.direct+b.direct,a.indirect+b.indirect);
}
