fn atm_horizonScreenYFromInfo(info:vec2f,v:f32)->f32 {
  let s=2.0*v-1.0;
  let y=select(info.x*(1.0-s*s),info.x+(1.0-info.x)*s*s,s>=0.0);
  return mix(v,y,info.y);
}
fn atm_horizonLutYFromInfo(info:vec2f,y:f32)->f32 {
  let d=y-info.x;
  let v=select(.5-.5*sqrt(clamp(-d/info.x,0.0,1.0)),.5+.5*sqrt(clamp(d/(1.0-info.x),0.0,1.0)),d>=0.0);
  return mix(y,v,info.y);
}
fn atm_horizonScreenY(u:f32,v:f32)->f32 {
  return atm_horizonScreenYFromInfo(atm_horizonInfo(u),v);
}
