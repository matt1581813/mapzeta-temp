@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let xy=vec2i(pixel.xy);/* ATM_HDR_SCENE_COLOR */
  let uv=(pixel.xy-atmosphere.viewport.xy)/atmosphere.viewport.zw;
/* ATM_SCENE_DEPTH_AERIAL */
  var ground=select(max(source.rgb,vec3f(0.0))*atmosphere.display.x,select(atm_inverseReinhard(max(source.rgb/max(source.a,1.0e-20),vec3f(0.0)))*coverage,max(source.rgb,vec3f(0.0)),atmosphere.display.w>1.5),atmosphere.display.w>.5 && atmosphere.display.w<2.5)*select(0.0,1.0,validSurface);
/* ATM_VOLUMETRIC_SURFACE_SHADOW */
  var background=vec3f(0.0);
  var alpha=1.0;
  if(coverage<1.0) {
    let ray=atm_pixelRay(uv);
    var sun=vec4f(0.0);
    if(atmosphere.display.y>0.0) {sun=textureLoad(sunColor,xy,0);}
    var moon=vec4f(0.0);
    if(atmosphere.display.z>0.0) {moon=textureLoad(moonColor,xy,0);}
    let sky=atm_skySample(atm_skyUv(ray,uv)).rgb*atmosphere.dispatch.xyz+atm_celestialAureoles(ray,coverage);
    let bodies=sun.rgb*atmosphere.display.y*(1.0-moon.a)+moon.rgb*atmosphere.display.z;
    background=select(atm_inverseReinhard(atmosphere.background.rgb),atmosphere.background.rgb,atmosphere.display.w>1.5)*atmosphere.background.a+sky*atmosphere.displayOptions.w*atmosphere.displayOptions.y+bodies;
/* ATM_BACKGROUND_ALPHA */
  }
  var combined=max(ground*AP.a+AP.rgb*atmosphere.displayOptions.w*coverage+background*(1.0-coverage),vec3f(0.0));
/* ATM_VOLUMETRIC_FROXEL_APPLY */
  return vec4f(combined,alpha);
}
