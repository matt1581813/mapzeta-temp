  var backgroundAlpha=atmosphere.background.a;
  if(any(bodies>vec3f(0.0)) || (atmosphere.displayOptions.y>.5 && any(sky>vec3f(0.0)))) {backgroundAlpha=1.0;}
  alpha=coverage+backgroundAlpha*(1.0-coverage);
