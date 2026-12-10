fn atm_srgb(linear:vec3f)->vec3f {return select(1.055*pow(linear,vec3f(1.0/2.4))-.055,12.92*linear,linear<=vec3f(.0031308));}
fn atm_displayColor(exposed:vec3f,alpha:f32)->vec3f {
  var mapped=exposed/(vec3f(max(alpha,1.0e-20))+exposed);
  // Artistic saturation in unbounded HDR can turn positive low-energy RGB
  // channels negative, then produce large hard yellow/red patches after clamp.
  let luminance=dot(mapped,vec3f(.2126,.7152,.0722));
  mapped=max(mix(vec3f(luminance),mapped,atmosphere.colorBalance.w),vec3f(0.0));
  mapped/=max(1.0,max(mapped.x,max(mapped.y,mapped.z)));
  return pow(mapped,vec3f(atmosphere.displayOptions.x));
}
