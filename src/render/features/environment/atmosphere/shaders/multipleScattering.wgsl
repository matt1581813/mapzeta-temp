@group(2) @binding(0) var transmittanceTexture:texture_2d<f32>;
@group(2) @binding(1) var outputTexture:texture_storage_2d<rgba16float,write>;

fn atm_loadT(uv: vec2f) -> vec3f {
  let size = vec2i(textureDimensions(transmittanceTexture));
  let xy = clamp(uv,vec2f(0.0),vec2f(1.0))*vec2f(size-vec2i(1));
  let a=vec2i(floor(xy)); let b=min(a+vec2i(1),size-vec2i(1)); let f=fract(xy);
  return mix(mix(textureLoad(transmittanceTexture,a,0).rgb,textureLoad(transmittanceTexture,vec2i(b.x,a.y),0).rgb,f.x),mix(textureLoad(transmittanceTexture,vec2i(a.x,b.y),0).rgb,textureLoad(transmittanceTexture,b,0).rgb,f.x),f.y);
}
fn atm_lightT(position: vec3f, height: f32, direction: vec3f) -> vec3f {
  let r = atmosphere.radii.x+height;
  let mu = dot(position,direction)/r;
  let horizon = -sqrt(max(0.0,height*(2.0*atmosphere.radii.x+height)))/r;
  if (mu < horizon) { return vec3f(0.0); }
  return atm_loadT(atm_transmittanceUv(height,mu));
}
@compute @workgroup_size(8,8,1)
fn atmosphereComputeMain(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(outputTexture);
  let pixel=vec2u(id.x,id.y+u32(atmosphere.dispatch.x));
  if(any(pixel>=size) || id.y>=u32(atmosphere.dispatch.y)) {return;}
  let uv=vec2f(pixel)/vec2f(size-vec2u(1));
  // r3 contract concentrates texels at the lower shell and solar horizon.
  let h=(atmosphere.radii.y-atmosphere.radii.x)*uv.y*uv.y;
  let origin=vec3f(0.0,0.0,atmosphere.radii.x+h);
  let signedU=uv.x*2.0-1.0;
  let mu=sign(signedU)*signedU*signedU; let light=vec3f(sqrt(max(0.0,1.0-mu*mu)),0.0,mu);
  let steps=u32(atmosphere.dispatch.z); let directions=u32(atmosphere.dispatch.w);
  var luminance=vec3f(0.0); var feedback=vec3f(0.0);
  for(var j=0u;j<directions;j++) {
    let z=1.0-2.0*(f32(j)+.5)/f32(directions); let phi=f32(j)*2.399963229728653;
    let xy=sqrt(max(0.0,1.0-z*z)); let direction=vec3f(xy*cos(phi),xy*sin(phi),z);
    let ray=AtmosphereRay(origin,direction,h); let segment=atm_segment(ray); let distance=segment.end;
    var T=vec3f(1.0); var L=vec3f(0.0); var R=vec3f(0.0);
    for(var i=0u;i<steps;i++) {
      let a=distance*(1.0-cos(ATM_PI*f32(i)/f32(steps)))*.5;
      let b=distance*(1.0-cos(ATM_PI*f32(i+1u)/f32(steps)))*.5;
      let t=(a+b)*.5; let point=origin+direction*t; let height=atm_height(origin,h,direction*t);
      let density=atm_density(height); let extinction=atm_extinction(density);
      let sigmaS=atmosphere.rayleigh.rgb*density.x+atmosphere.mieScatter.rgb*density.y;
      let integrated=atm_sourceIntegral(extinction,b-a);
      L+=T*sigmaS*atm_lightT(point,height,light)*integrated/(4.0*ATM_PI);
      R+=T*sigmaS*integrated;
      T*=exp(-extinction*(b-a));
    }
    if(segment.ground) {
      let ground=origin+direction*distance; let cosine=max(dot(normalize(ground),light),0.0);
      L+=T*atmosphere.groundAlbedo.rgb*atm_lightT(ground,0.0,light)*(cosine/ATM_PI);
      R+=T*atmosphere.groundAlbedo.rgb;
    }
    luminance+=L/f32(directions); feedback+=R/f32(directions);
  }
  if(any(feedback>=vec3f(1.0))) {textureStore(outputTexture,vec2i(pixel),vec4f(-1.0));return;}
  textureStore(outputTexture,vec2i(pixel),vec4f(luminance/(vec3f(1.0)-feedback),1.0));
}
