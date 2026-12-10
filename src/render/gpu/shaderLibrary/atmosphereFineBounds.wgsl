// Guard two compact rows beyond the consumed band. Queries near a rolled or
// clipped column's guard blend back to the base volume before leaving coverage.
fn atm_fineBounds(info:vec2f,rows:f32)->vec2f {
  let width=atmosphere.aerialPerspective.z;let pad=2.0/(rows-1.0);
  return vec2f(max(0.0,atm_horizonLutYFromInfo(info,max(0.0,info.x-width))-pad),
               min(1.0,atm_horizonLutYFromInfo(info,min(1.0,info.x+width))+pad));
}
