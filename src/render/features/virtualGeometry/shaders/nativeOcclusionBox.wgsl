struct Placement { color:vec4f, high:vec4f, low:vec4f, projection:vec4u }
struct View { matrix:mat4x4f, high:vec4f, low:vec4f }
fn boxHidden(lo:vec3f,hi:vec3f,p:Placement)->bool {
  let origin=view.matrix*vec4f(translateHighLowRelativeToEye(p.high.xyz,p.low.xyz,view.high.xyz,view.low.xyz),1);
  let m=projections[p.projection.x];
  var uvMin=vec2f(1);
  var uvMax=vec2f(0);
  var nearest=0.0;
  for(var corner=0u;corner<8u;corner++){
    let point=select(lo,hi,(vec3u(corner)&vec3u(1,2,4))!=vec3u(0));
    let clip=m*vec4f(point,0)+origin;
    if(clip.w<=0 || clip.z>=clip.w){return false;}
    let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+vec2f(0.5);
    uvMin=min(uvMin,uv);
    uvMax=max(uvMax,uv);
    nearest=max(nearest,clip.z/clip.w);
  }
  let guard=0.5/vec2f(textureDimensions(pyramid,0));
  return footprintOccluded(vec4f(uvMin-guard,uvMax+guard),nearest+max(1e-7,nearest*1e-5),true);
}

