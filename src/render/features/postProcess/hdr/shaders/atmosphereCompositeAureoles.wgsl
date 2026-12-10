// Full-resolution forward aerosol lobes for the atmosphere composite variants.
@group(2) @binding(9) var transmittanceTexture:texture_2d<f32>;

fn atm_transmittanceUv(height:f32,mu:f32)->vec2f {
  let r=atmosphere.radii.x+height;
  let shell=atmosphere.radii.y;
  let horizonPath=sqrt((shell-atmosphere.radii.x)*(shell+atmosphere.radii.x));
  let rho=sqrt(height*(2.0*atmosphere.radii.x+height));
  let closestDistance=shell-r;
  let radial=r*mu;
  let distance=sqrt(max(0.0,radial*radial+closestDistance*(shell+r)))-radial;
  return vec2f((distance-closestDistance)/max(rho+horizonPath-closestDistance,1.0e-6),rho/horizonPath);
}

fn atm_aureoleChordSquared(view:vec3f,light:vec3f)->f32 {
  // Sub-degree lobes need the small difference directly, before it rounds
  // against 1.0 in dot(view,light).
  let delta=view-light;
  return dot(delta,delta);
}

fn atm_aureoleSourceT(ray:AtmosphereRay,segment:AtmosphereSegment,light:vec3f)->vec3f {
  let tangent=-sqrt(ray.height*(2.0*atmosphere.radii.x+ray.height));
  if (dot(ray.origin,light)<tangent) { return vec3f(0.0); }

  // Near forward scattering, the incoming and outgoing paths approximate
  // the direct column to the shell. Reuse the medium's spectral transmission.
  let delta=ray.direction*segment.entry;
  let height=clamp(atm_height(ray.origin,ray.height,delta),0.0,atmosphere.radii.y-atmosphere.radii.x);
  return atm_lightT(ray.origin+delta,height,light);
}

fn atm_aureoleAerosolColumn(ray:AtmosphereRay,segment:AtmosphereSegment)->f32 {
  let closest=clamp(-dot(ray.origin,ray.direction),segment.entry,segment.end);
  let delta=ray.direction*closest;
  let height=max(0.0,atm_height(ray.origin,ray.height,delta));
  let radius=atmosphere.radii.x+height;
  let slope=abs(dot(ray.origin+delta,ray.direction))/radius;
  let scaleHeight=atmosphere.radii.w;
  // Solve the local spherical height expansion for one aerosol scale height.
  // The curvature term keeps the effective slant depth finite at the tangent.
  let slant=2.0*scaleHeight/(slope+sqrt(slope*slope+2.0*scaleHeight/radius));
  let before=(closest-segment.entry)/slant;
  let after=(segment.end-closest)/slant;
  return exp(-height/scaleHeight)*slant*((1.0-exp(-before))+(1.0-exp(-after)));
}

fn atm_solarAureolePhase(view:vec3f)->f32 {
  let sun=atmosphere.sunDirectionLux;
  let glow=atmosphere.solarGlow;
  let intensity=max(0.0,1.0+atmosphere.localY.w);
  if (intensity<=0.0 || atmosphere.sunColor.w<=0.5 || sun.w<=0.0 || (glow.x<=0.0 && glow.w<=0.0)) {
    return 0.0;
  }
  let scale=clamp(1.0+atmosphere.localX.w,0.01,16.0);
  let scaleSquared=scale*scale;
  let chord=atm_aureoleChordSquared(view,sun.xyz);
  // Keep the entire taper in the forward lobe, including at the largest scales.
  let taperAngle=chord/min(scaleSquared,0.5/0.0025);
  if (taperAngle>=0.0025) { return 0.0; } // 2.9 degrees at unit scale
  let angle=chord/scaleSquared;
  let elevation=dot(atmosphere.localUp.xyz,sun.xyz);
  let lowSun=1.0-0.8*smoothstep(0.08,0.55,elevation);
  let width=0.0062*mix(1.0,1.4,smoothstep(1.0,3.0,glow.y));
  let core=(30.0*glow.x+55.0*glow.w)*exp(-angle/(width*width));
  let wing=(7.0*glow.x+10.0*glow.w)*exp(-angle/0.000196);
  return (core+wing)*lowSun*(1.0-smoothstep(0.0016,0.0025,taperAngle))*intensity;
}

fn atm_lunarAureolePhase(view:vec3f)->f32 {
  let moon=atmosphere.moonDirectionLux;
  let intensity=max(0.0,1.0+atmosphere.mieScatter.w);
  if (intensity<=0.0 || moon.w<=0.0) { return 0.0; }
  let scale=clamp(1.0+atmosphere.localUp.w,0.01,16.0);
  let scaleSquared=scale*scale;
  let chord=atm_aureoleChordSquared(view,moon.xyz);
  let taperAngle=chord/min(scaleSquared,0.5/0.0225);
  if (taperAngle>=0.0225) { return 0.0; } // 8.6 degrees at unit scale
  let angle=chord/scaleSquared;
  let sun=atmosphere.sunDirectionLux;
  // The low-contrast corona disappears as direct sunlight dominates. This
  // twilight transition depends on illumination, independently of camera EV.
  let elevation=dot(atmosphere.localUp.xyz,sun.xyz);
  let daylight=smoothstep(-0.10,0.025,elevation)*smoothstep(0.0,1000.0,sun.w);
  let core=120.0*exp(-angle/0.000169); // 0.75-degree e-folding width
  let wing=12.0*exp(-angle/0.002025);  // still visible at 4–6 degrees
  return (core+wing)*(1.0-daylight)*(1.0-smoothstep(0.0169,0.0225,taperAngle))*intensity;
}

fn atm_celestialAureoles(ray:AtmosphereRay,coverage:f32)->vec3f {
  if (atmosphere.displayOptions.y<=0.5 || coverage>=1.0) { return vec3f(0.0); }
  let solarPhase=atm_solarAureolePhase(ray.direction);
  let lunarPhase=atm_lunarAureolePhase(ray.direction);
  if (solarPhase<=0.0 && lunarPhase<=0.0) { return vec3f(0.0); }
  let segment=atm_segment(ray);
  if (segment.end<=segment.entry || segment.ground || ray.height<0.0) { return vec3f(0.0); }

  let mie=atmosphere.mieScatter.rgb*atm_aureoleAerosolColumn(ray,segment);
  var energy=vec3f(0.0);
  if (solarPhase>0.0) {
    let sun=atmosphere.sunDirectionLux;
    energy+=atmosphere.sunColor.rgb*atm_aureoleSourceT(ray,segment,sun.xyz)*(sun.w*solarPhase);
  }
  if (lunarPhase>0.0) {
    let moon=atmosphere.moonDirectionLux;
    // Neutral silver-blue aerosol tint aloft. The spectral column reddens it
    // naturally as the optical path lengthens toward the horizon.
    let silver=vec3f(0.80,1.0,1.36);
    energy+=silver*atmosphere.moonColor.rgb*atm_aureoleSourceT(ray,segment,moon.xyz)*(moon.w*lunarPhase);
  }
  return energy*mie/65536.0; // Same scene-radiance units as SkyView.
}
