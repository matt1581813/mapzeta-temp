  var coverage=0.0;
  var AP=vec4f(0.0,0.0,0.0,1.0);
  var validSurface=false;
  if(source.a>0.0) {
    let depth=textureLoad(sceneDepth,xy,0);
    let reconstructed=MZ_reconstructSceneDepth(pixel.xy,depth,atmosphere.viewport,atmosphere.inverseProjection,true);
    validSurface=reconstructed.valid;
    if(validSurface) {
      coverage=clamp(source.a,0.0,1.0);
      AP=atm_sceneAerialResolved(uv,max(0.0,-reconstructed.positionEC.z));
    }
  }
