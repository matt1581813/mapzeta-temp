// Porous opaque ground darkens as it wets. The added dielectric lobe narrows with the water film.
if (naturalLighting.weatherSurface.x>0. && reflectance.a>=.999) {
    let wet=naturalLighting.weatherSurface.x;
    let rough=mix(.53,.24,wet);
    let viewDir=normalize(-positionRelativeWC);
    let halfDir=normalize(viewDir+naturalLighting.sunDirectionLux.xyz);
    let nh=max(0.,dot(normal,halfDir));
    let a2=rough*rough*rough*rough;
    let d=1.+nh*nh*(a2-1.);
    let lobe=.016*wet*a2/max(.015,d*d);
    let land=reflectance.rgb*mix(1.,.62,wet)+vec3f(lobe);
    return vec4f(land*irradiance*(naturalLighting.normalScale.w/(65536.*3.14159265)),reflectance.a);
}
