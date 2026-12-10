// Preserve the scene TAA result/history; correlate each cloud tap with its own opaque ray.
fn loadTemporalCloud(pixel:vec2i)->vec4f {
  if(temporal.cloudComposition.y<.5){return textureLoad(cloudColor0,pixel,0);}
  return textureLoad(cloudColor1,pixel,0);
}
fn temporalCloudComplete(pixel:vec2i)->bool {
  if(temporal.cloudComposition.y<.5){return textureLoad(cloudComplete0,pixel,0).r>.5;}
  return textureLoad(cloudComplete1,pixel,0).r>.5;
}
// Kept separate so native controls can retain the pre-range residual instead of hiding it behind clamp.
fn composeTemporalCloudRaw(resolved:vec4f,pixel:vec4f)->vec4f {
  let position=pixel.xy+temporal.jitter.xy*temporal.viewportWeight.xy-.5;
  let base=vec2i(floor(position));let fraction=fract(position);
  let hi=vec2i(temporal.viewportWeight.xy)-1;
  // Complete history estimates the display pixel. Only clipped rays are on the
  // current opaque raster; keep their coverage and radiance paired at silhouettes.
  let center=vec2i(pixel.xy);
  let complete=temporalCloudComplete(center);
  let stable=loadTemporalCloud(center);
  var cloud=vec4f(0);var scene=vec4f(0);var blocked=vec4f(0);
  for(var y=0;y<2;y++){for(var x=0;x<2;x++){
    let weight=select(1.0-fraction.x,fraction.x,x==1)*select(1.0-fraction.y,fraction.y,y==1);
    let coordinate=clamp(base+vec2i(x,y),vec2i(0),hi);
    var c=stable;
    if(any(coordinate!=center) && !(complete && temporalCloudComplete(coordinate))){c=loadTemporalCloud(coordinate);}
    let s=textureLoad(sceneColor,coordinate,0);
    cloud+=c*weight;scene+=s*weight;blocked+=s*(c.a*weight);
  }}
  let c=vec4f(cloud.rgb*temporal.cloudComposition.x,cloud.a);
  // covariance(T,S) avoids multiplying a foreground tap by an unrelated background cloud alpha.
  return c+(1.0-cloud.a)*resolved+scene*cloud.a-blocked;
}
fn composeTemporalCloud(resolved:vec4f,pixel:vec4f)->vec4f {
  let color=composeTemporalCloudRaw(resolved,pixel);
  // A temporal scene residual can leave the physical range, especially over transparent backgrounds.
  return vec4f(max(color.rgb,vec3f(0)),clamp(color.a,0.0,1.0));
}
