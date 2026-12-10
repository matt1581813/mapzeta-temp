// Exact accepted Cesium surface lighting body (Apache-2.0); only group0 becomes group1.

struct NaturalLightingUniforms {
  sunDirectionLux: vec4f,
  sunColor: vec4f,
  moonPositionLux: vec4f,
  moonColor: vec4f,
  normalScale: vec4f,
  atmosphereObserver: vec4f, atmosphereMapScale: vec4f, atmosphereRadii: vec4f,
  // WEATHER_SURFACE_MEMBERS
};
@group(1) @binding(0) var<uniform> naturalLighting: NaturalLightingUniforms;
@group(1) @binding(1) var atmosphereTransmittance:texture_2d<f32>;
fn globeAtmosphereTransmission(relativeWC:vec3f, sourceWC:vec3f)->vec3f {
  let observer=naturalLighting.atmosphereObserver;
  let delta=relativeWC*naturalLighting.atmosphereMapScale.xyz;
  let point=observer.xyz+delta;
  let bottom=naturalLighting.atmosphereRadii.x;let top=naturalLighting.atmosphereRadii.y;
  let h=max(0.0,observer.w+(2.0*dot(observer.xyz,delta)+dot(delta,delta))/(length(observer.xyz)+length(point)));
  if(h>=top-bottom || length(sourceWC)==0.0) {return vec3f(1.0);}
  let direction=normalize(sourceWC*naturalLighting.atmosphereMapScale.xyz);
  let r=bottom+h;let mu=dot(point,direction)/r;
  let rho=sqrt(max(0.0,h*(2.0*bottom+h)));let H=sqrt((top-bottom)*(top+bottom));
  if(mu < -rho/r) {return vec3f(0.0);}
  let d=max(0.0,sqrt(max(0.0,r*r*mu*mu+(top-r)*(top+r)))-r*mu);let dmin=top-r;
  let uv=clamp(vec2f((d-dmin)/max(rho+H-dmin,1.0e-6),rho/H),vec2f(0.0),vec2f(1.0));
  let size=vec2i(textureDimensions(atmosphereTransmittance));let xy=uv*vec2f(size-vec2i(1));
  let a=vec2i(floor(xy));let b=min(a+vec2i(1),size-vec2i(1));let f=fract(xy);
  return mix(mix(textureLoad(atmosphereTransmittance,a,0).rgb,textureLoad(atmosphereTransmittance,vec2i(b.x,a.y),0).rgb,f.x),mix(textureLoad(atmosphereTransmittance,vec2i(a.x,b.y),0).rgb,textureLoad(atmosphereTransmittance,b,0).rgb,f.x),f.y);
}
fn applyNaturalLighting(reflectance: vec4f, normalWC: vec3f, positionWC: vec3f, positionRelativeWC: vec3f) -> vec4f {
  let normal = normalize(normalWC);
  let sunCosine = max(dot(normal, naturalLighting.sunDirectionLux.xyz), 0.0);
  // Lunar parallax varies across the globe, independently of the observer.
  let toMoon = select(naturalLighting.moonPositionLux.xyz - positionWC, naturalLighting.moonPositionLux.xyz, naturalLighting.moonColor.w > .5);
  let moonDirection = toMoon / max(length(toMoon), 1.0);
  let moonCosine = max(dot(normal, moonDirection), 0.0);
  let irradiance = naturalLighting.sunColor.rgb * (naturalLighting.sunDirectionLux.w * sunCosine) * select(vec3f(1.0), globeAtmosphereTransmission(positionRelativeWC, naturalLighting.sunDirectionLux.xyz), naturalLighting.atmosphereMapScale.w > .5)
    + naturalLighting.moonColor.rgb * (naturalLighting.moonPositionLux.w * moonCosine) * globeAtmosphereTransmission(positionRelativeWC, moonDirection);
  // Lambert: reflectance * E * cosine / pi. Store pre-exposed L / 65536;
  // the same frame's display compensates the exposure without changing lux.
  // WEATHER_SURFACE_RESPONSE
  return vec4f(reflectance.rgb * irradiance * (naturalLighting.normalScale.w / (65536.0 * 3.141592653589793)), reflectance.a);
}
