@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let xy=vec2i(pixel.xy);let encodedSource=textureLoad(sceneColor,xy,0);let encodedStraight=encodedSource.rgb/max(encodedSource.a,1.0e-20);let linearStraight=select(pow((max(encodedStraight,vec3f(0.0))+.055)/1.055,vec3f(2.4)),encodedStraight/12.92,encodedStraight<=vec3f(.04045));let source=select(vec4f(linearStraight*encodedSource.a,encodedSource.a),encodedSource,atmosphere.display.w==4.0);
  let uv=(pixel.xy-atmosphere.viewport.xy)/atmosphere.viewport.zw;
/* ATM_SCENE_DEPTH_AERIAL */
  let ground=select(max(source.rgb,vec3f(0.0))*atmosphere.display.x,atm_inverseReinhard(max(source.rgb/max(source.a,1.0e-20),vec3f(0.0)))*coverage,atmosphere.display.w>.5)*select(0.0,1.0,validSurface);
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
    background=atm_inverseReinhard(atmosphere.background.rgb)*atmosphere.background.a+sky*atmosphere.displayOptions.w*atmosphere.displayOptions.y+bodies;
/* ATM_BACKGROUND_ALPHA */
  }
  var combined=max(ground*AP.a+AP.rgb*atmosphere.displayOptions.w*coverage+background*(1.0-coverage),vec3f(0.0));
  combined*=atmosphere.colorBalance.rgb;
  let mapped=atm_displayColor(combined,alpha);
  return vec4f(atm_srgb(mapped)*alpha,alpha);
}
