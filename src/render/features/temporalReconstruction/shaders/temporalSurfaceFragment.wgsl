// Motion is previous unjittered top-left UV minus current unjittered UV,matching the original resolve convention.
struct TemporalSurfaceOutput { @location(0) color:vec4f, @location(1) motion:vec2f, @location(2) surface:vec2f }
fn temporalSurfaceOutput(color:vec4f,currentClip:vec4f,previousClip:vec4f,rawDepth:f32)->TemporalSurfaceOutput {
  var out:TemporalSurfaceOutput;
  out.color=color;
  out.motion=vec2f(0.0);
  out.surface=vec2f(rawDepth,temporalInvalid);
  // A previous point behind the eye has no usable reprojected pixel. Raw depth0 alone is not an empty-surface test.
  if(temporalSurface.parameters.z!=0.0&&currentClip.w>0.0&&previousClip.w>0.0){
    let currentUv=vec2f(currentClip.x/currentClip.w*.5+.5,.5-currentClip.y/currentClip.w*.5)-temporalSurface.parameters.xy;
    let previousUv=vec2f(previousClip.x/previousClip.w*.5+.5,.5-previousClip.y/previousClip.w*.5);
    let previousDepth=previousClip.z/previousClip.w;
    let rigid=temporalSurface.parameters.w!=0.0;
    let valid=all(previousUv>=vec2f(0.0))&&all(previousUv<=vec2f(1.0))&&(!rigid||(previousDepth>0.0&&previousDepth<=1.0));
    out.motion=select(vec2f(0.0),clamp(previousUv-currentUv,vec2f(-2.0),vec2f(2.0)),valid);
    out.surface.y=select(temporalInvalid,select(temporalTerrain,previousDepth,rigid),valid);
  }
  return out;
}
