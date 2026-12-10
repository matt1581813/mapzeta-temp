  let depth=textureLoad(sceneDepth,xy,0);
  let reconstructed=MZ_reconstructSceneDepth(pixel.xy,depth,atmosphere.viewport,atmosphere.inverseProjection,source.a>0.0);
  let coverage=select(0.0,clamp(source.a,0.0,1.0),reconstructed.valid);
  var AP=vec4f(0.0,0.0,0.0,1.0);
  if(reconstructed.valid) {
    AP=atm_sceneAerialResolved(uv,max(0.0,-reconstructed.positionEC.z));
  }
