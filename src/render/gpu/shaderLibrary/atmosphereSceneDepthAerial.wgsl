  var coverage=0.0;
  var AP=vec4f(0.0,0.0,0.0,1.0);
  var validSurface=false;
  var surfDistM=0.0;
  var surfPosEC=vec3f(0.0);
  if(source.a>0.0) {
    let depth=textureLoad(sceneDepth,xy,0);
    let reconstructed=MZ_reconstructSceneDepth(pixel.xy,depth,atmosphere.viewport,atmosphere.inverseProjection,true);
    validSurface=reconstructed.valid;
    if(validSurface) {
      coverage=clamp(source.a,0.0,1.0);
      surfPosEC=reconstructed.positionEC;
      surfDistM=length(reconstructed.positionEC);
      AP=atm_sceneAerialResolved(uv,max(0.0,-reconstructed.positionEC.z));
    }
  }
