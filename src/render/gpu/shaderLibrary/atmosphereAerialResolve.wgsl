fn atm_aerialResolved(uv:vec2f,viewDistance:f32)->vec4f {
  var value=atm_aerialSample(uv,viewDistance);

  return vec4f(value.rgb*(atmosphere.aerialPerspective.w/65536.0),value.a);
}
