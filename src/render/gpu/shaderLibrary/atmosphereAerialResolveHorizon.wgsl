fn atm_aerialResolved(uv:vec2f,viewDistance:f32)->vec4f {
  var value=atm_aerialSample(uv,viewDistance);
  let weight=atm_horizonWeight(uv);if(weight>0.0) {value=mix(value,atm_horizonSample(uv,viewDistance,value),weight);}
  return vec4f(value.rgb*(atmosphere.aerialPerspective.w/65536.0),value.a);
}
