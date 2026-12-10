@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let xy=vec2i(pixel.xy);/* ATM_HDR_SCENE_COLOR */let sun=textureLoad(sunColor,xy,0);let moon=textureLoad(moonColor,xy,0);
  let uv=(pixel.xy-atmosphere.viewport.xy)/atmosphere.viewport.zw;let ray=atm_pixelRay(uv);
/* ATM_SCENE_DEPTH_AERIAL */
  let sky=atm_skySample(atm_skyUv(ray,uv)).rgb*atmosphere.dispatch.xyz+atm_celestialAureoles(ray,coverage);
  let ground=select(max(source.rgb,vec3f(0.0))*atmosphere.display.x,select(atm_inverseReinhard(max(source.rgb/max(source.a,1.0e-20),vec3f(0.0)))*coverage,max(source.rgb,vec3f(0.0)),atmosphere.display.w>1.5),atmosphere.display.w>.5 && atmosphere.display.w<2.5)*select(0.0,1.0,reconstructed.valid);
  let bodies=sun.rgb*atmosphere.display.y*(1.0-moon.a)+moon.rgb*atmosphere.display.z;
  let background=select(atm_inverseReinhard(atmosphere.background.rgb),atmosphere.background.rgb,atmosphere.display.w>1.5)*atmosphere.background.a+sky*atmosphere.displayOptions.w*atmosphere.displayOptions.y+bodies;
  var combined=max(ground*AP.a+AP.rgb*atmosphere.displayOptions.w*coverage+background*(1.0-coverage),vec3f(0.0));
/* ATM_BACKGROUND_ALPHA */
  return vec4f(combined,alpha);
}
