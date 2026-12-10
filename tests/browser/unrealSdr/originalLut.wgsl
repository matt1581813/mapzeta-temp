// Derived from Unreal Engine 5.7.4. Copyright Epic Games, Inc. All Rights Reserved.
// Internal project/team build; Unreal Engine EULA applies.

const ueAp1ToXyz = transpose(mat3x3f(
  vec3f(0.6624541811, 0.1340042065, 0.1561876870),
  vec3f(0.2722287168, 0.6740817658, 0.0536895174),
  vec3f(-0.0055746495, 0.0040607335, 1.0103391003)));
const ueXyzToAp0 = transpose(mat3x3f(
  vec3f(1.0498110175, 0.0, -0.0000974845),
  vec3f(-0.4959030231, 1.3733130458, 0.0982400361),
  vec3f(0.0, 0.0, 0.9912520182)));
const ueAp0ToAp1 = transpose(mat3x3f(
  vec3f(1.4514393161, -0.2365107469, -0.2149285693),
  vec3f(-0.0765537734, 1.1762296998, -0.0996759264),
  vec3f(0.0083161484, -0.0060324498, 0.9977163014)));
const ueAp1Luma = vec3f(0.2722287168, 0.6740817658, 0.0536895174);

fn ueRgbSaturation(rgb:vec3f)->f32 {
  let lo=min(min(rgb.r,rgb.g),rgb.b);
  let hi=max(max(rgb.r,rgb.g),rgb.b);
  return (max(hi,1e-10)-max(lo,1e-10))/max(hi,1e-2);
}
fn ueRgbYc(rgb:vec3f)->f32 {
  let r=rgb.r; let g=rgb.g; let b=rgb.b;
  let chroma=sqrt(b*(b-g)+g*(g-r)+r*(r-b));
  return (b+g+r+1.75*chroma)/3.0;
}
fn ueSigmoid(x:f32)->f32 {
  let t=max(1.0-abs(0.5*x),0.0);
  return 0.5*(1.0+sign(x)*(1.0-t*t));
}
fn ueGlow(yc:f32,gain:f32,mid:f32)->f32 {
  if(yc<=2.0/3.0*mid){return gain;}
  if(yc>=2.0*mid){return 0.0;}
  return gain*(mid/yc-0.5);
}
fn ueHue(rgb:vec3f)->f32 {
  var hue=0.0;
  if(!(rgb.r==rgb.g && rgb.g==rgb.b)){
    hue=(180.0/3.141592653589793)*atan2(sqrt(3.0)*(rgb.g-rgb.b),2.0*rgb.r-rgb.g-rgb.b);
  }
  if(hue<0.0){hue+=360.0;}
  return clamp(hue,0.0,360.0);
}
// filmA: slope, toe, shoulder, black clip. Parameters are prepared before encode.
fn ueFilmToneMap(colorAp1:vec3f,filmA:vec4f,whiteClip:f32)->vec3f {
  var colorAp0=(ueXyzToAp0*ueAp1ToXyz)*colorAp1;
  let saturation=ueRgbSaturation(colorAp0);
  let yc=ueRgbYc(colorAp0);
  let glow=1.0+ueGlow(yc,0.05*ueSigmoid((saturation-0.4)/0.2),0.08);
  colorAp0*=glow;
  var hue=ueHue(colorAp0);
  if(hue>180.0){hue-=360.0;}
  let hueRamp=smoothstep(0.0,1.0,1.0-abs(2.0*hue/135.0));
  colorAp0.r+=hueRamp*hueRamp*saturation*(0.03-colorAp0.r)*(1.0-0.82);
  var working=max(vec3f(0.0),ueAp0ToAp1*colorAp0);
  working=mix(vec3f(dot(working,ueAp1Luma)),working,0.96);
  let slope=filmA.x; let toe=filmA.y; let shoulder=filmA.z; let blackClip=filmA.w;
  let toeScale=1.0+blackClip-toe;
  let shoulderScale=1.0+whiteClip-shoulder;
  let logMatch=log(0.18)/log(10.0);
  var toeMatch:f32;
  if(toe>0.8){
    toeMatch=(1.0-toe-0.18)/slope+logMatch;
  } else {
    let bt=(0.18+blackClip)/toeScale-1.0;
    toeMatch=logMatch-0.5*log((1.0+bt)/(1.0-bt))*(toeScale/slope);
  }
  let straightMatch=(1.0-toe)/slope-toeMatch;
  let shoulderMatch=shoulder/slope-straightMatch;
  // WGSL log(0) is indeterminate. Evaluate the finite toe limit at black;
  // this changes no positive-normal input and is explicitly tested against HLSL.
  let logColor=log(max(working,vec3f(1.17549435e-38)))/log(10.0);
  let straight=slope*(logColor+straightMatch);
  var toeColor=vec3f(-blackClip)+2.0*toeScale/(vec3f(1.0)+exp((-2.0*slope/toeScale)*(logColor-toeMatch)));
  var shoulderColor=vec3f(1.0+whiteClip)-2.0*shoulderScale/(vec3f(1.0)+exp((2.0*slope/shoulderScale)*(logColor-shoulderMatch)));
  toeColor=select(straight,toeColor,logColor<vec3f(toeMatch));
  shoulderColor=select(straight,shoulderColor,logColor>vec3f(shoulderMatch));
  var t=clamp((logColor-toeMatch)/(shoulderMatch-toeMatch),vec3f(0.0),vec3f(1.0));
  if(shoulderMatch<toeMatch){t=vec3f(1.0)-t;}
  t=(vec3f(3.0)-2.0*t)*t*t;
  var tone=mix(toeColor,shoulderColor,t);
  tone=mix(vec3f(dot(tone,ueAp1Luma)),tone,0.93);
  return max(vec3f(0.0),tone);
}

struct UnrealSdrParameters {
  filmA:vec4f, filmB:vec4f, whiteBalance:vec4f, ranges:vec4f,
  colorScale:vec4f, overlay:vec4f, polynomial:vec4f,
  global_saturation:vec4f, global_contrast:vec4f, global_gamma:vec4f, global_gain:vec4f, global_offset:vec4f,
  shadows_saturation:vec4f, shadows_contrast:vec4f, shadows_gamma:vec4f, shadows_gain:vec4f, shadows_offset:vec4f,
  midtones_saturation:vec4f, midtones_contrast:vec4f, midtones_gamma:vec4f, midtones_gain:vec4f, midtones_offset:vec4f,
  highlights_saturation:vec4f, highlights_contrast:vec4f, highlights_gamma:vec4f, highlights_gain:vec4f, highlights_offset:vec4f,
};
const ueXyzToAp1=transpose(mat3x3f(vec3f(1.6410233797,-.3248032942,-.2364246952),vec3f(-.6636628587,1.6153315917,.0167563477),vec3f(.0117218943,-.0082844420,.9883948585)));
const ueAp0ToXyz=transpose(mat3x3f(vec3f(.9525523959,0,.0000936786),vec3f(.3439664498,.7281660966,-.0721325464),vec3f(0,0,1.0088251844)));
const ueSrgbToXyz=transpose(mat3x3f(vec3f(.4123907993,.3575843394,.1804807884),vec3f(.2126390059,.7151686788,.0721923154),vec3f(.0193308187,.1191947798,.9505321522)));
const ueXyzToSrgb=transpose(mat3x3f(vec3f(3.2409699419,-1.5373831776,-.4986107603),vec3f(-.9692436363,1.8759675015,.0415550574),vec3f(.0556300797,-.2039769589,1.0569715142)));
const ueD65ToD60=transpose(mat3x3f(vec3f(1.0130349146,.0061052578,-.0149709436),vec3f(.0076982301,.9981633521,-.0050320385),vec3f(-.0028413174,.0046851567,.9245061375)));
const ueD60ToD65=transpose(mat3x3f(vec3f(.9872240087,-.0061132286,.0159532883),vec3f(-.0075983718,1.0018614847,.0053300358),vec3f(.0030725771,-.0050959615,1.0816806031)));
const ueSrgbToAp1=ueXyzToAp1*(ueD65ToD60*ueSrgbToXyz);
const ueAp1ToSrgb=ueXyzToSrgb*(ueD60ToD65*ueAp1ToXyz);
fn ueLogToLin(v:vec3f)->vec3f {return exp2((v-444.0/1023.0)*14.0)*.18;}
fn ueLinToLog(v:vec3f)->vec3f {return clamp(log2(v)/14.0-log2(.18)/14.0+444.0/1023.0,vec3f(0),vec3f(1));}
fn ueLinearToSrgb(v:vec3f)->vec3f {return select(pow(max(v,vec3f(.00313067)),vec3f(1.0/2.4))*1.055-.055,v*12.92,v<vec3f(.00313067));}
fn uePlanckian(t:f32)->vec2f {
  let u=(.860117757+1.54118254e-4*t+1.28641212e-7*t*t)/(1.0+8.42420235e-4*t+7.08145163e-7*t*t);
  let v=(.317398726+4.22806245e-5*t+4.20481691e-8*t*t)/(1.0-2.89741816e-5*t+1.61456053e-7*t*t);
  return vec2f(3*u,2*v)/(2*u-8*v+4);
}
fn ueDaylight(temperature:f32)->vec2f {
  let t=temperature*(1.4388/1.438); let inv=1.0/t;
  let x=select(.237040+(.24748e3+(1.9018e6-2.0064e9*inv)*inv)*inv,.244063+(.09911e3+(2.9678e6-4.6070e9*inv)*inv)*inv,t<=7000);
  return vec2f(x,-3*x*x+2.87*x-.275);
}
fn ueIsothermal(t:f32,tint:f32)->vec2f {
  var u=(.860117757+1.54118254e-4*t+1.28641212e-7*t*t)/(1.0+8.42420235e-4*t+7.08145163e-7*t*t);
  var v=(.317398726+4.22806245e-5*t+4.20481691e-8*t*t)/(1.0-2.89741816e-5*t+1.61456053e-7*t*t);
  let a=1.41213984e6+1189.62*t+t*t; let b=6.19363586e6-179.456*t+t*t;
  let uv=normalize(vec2f((-1.13758118e9-1.91615621e6*t-1.53177*t*t)/(a*a),(1.97471536e9-705674*t-308.607*t*t)/(b*b)));
  u+=uv.y*tint*.05; v-=uv.x*tint*.05;
  return vec2f(3*u,2*v)/(2*u-8*v+4);
}
fn ueXyToXyz(xy:vec2f)->vec3f {return vec3f(xy.x/max(xy.y,1e-10),1,(1.0-xy.x-xy.y)/max(xy.y,1e-10));}
fn ueWhiteBalance(color:vec3f,p:vec4f)->vec3f {
  let planck=uePlanckian(p.x);
  var src=select(ueDaylight(p.x),planck,p.x<4000)+ueIsothermal(p.x,p.y)-planck;
  var dst=vec2f(.31270,.32900);
  if(p.z==0.0){let swap=src;src=dst;dst=swap;}
  let cone=transpose(mat3x3f(vec3f(.8951,.2664,-.1614),vec3f(-.7502,1.7135,.0367),vec3f(.0389,-.0685,1.0296)));
  let inv=transpose(mat3x3f(vec3f(.9869929,-.1470543,.1599627),vec3f(.4323053,.5183603,.0492912),vec3f(-.0085287,.0400428,.9684867)));
  let ratio=(cone*ueXyToXyz(dst))/(cone*ueXyToXyz(src));
  let adaptation=inv*(mat3x3f(vec3f(ratio.x,0,0),vec3f(0,ratio.y,0),vec3f(0,0,ratio.z))*cone);
  return (ueXyzToSrgb*(adaptation*ueSrgbToXyz))*color;
}
fn ueColorCorrect(input:vec3f,saturation:vec4f,contrast:vec4f,gamma:vec4f,gain:vec4f,offset:vec4f)->vec3f {
  var color=max(vec3f(0),mix(vec3f(dot(input,ueAp1Luma)),input,saturation.xyz*saturation.w));
  color=pow(color*(1.0/.18),contrast.xyz*contrast.w)*.18;
  color=pow(color,1.0/(gamma.xyz*gamma.w));
  return color*(gain.xyz*gain.w)+(offset.xyz+offset.w);
}
fn ueColorCorrectAll(color:vec3f,p:UnrealSdrParameters)->vec3f {
  let luma=dot(color,ueAp1Luma);
  let shadow=ueColorCorrect(color,p.shadows_saturation*p.global_saturation,p.shadows_contrast*p.global_contrast,p.shadows_gamma*p.global_gamma,p.shadows_gain*p.global_gain,p.shadows_offset+p.global_offset);
  let highlight=ueColorCorrect(color,p.highlights_saturation*p.global_saturation,p.highlights_contrast*p.global_contrast,p.highlights_gamma*p.global_gamma,p.highlights_gain*p.global_gain,p.highlights_offset+p.global_offset);
  let mid=ueColorCorrect(color,p.midtones_saturation*p.global_saturation,p.midtones_contrast*p.global_contrast,p.midtones_gamma*p.global_gamma,p.midtones_gain*p.global_gain,p.midtones_offset+p.global_offset);
  let sw=1.0-smoothstep(0.0,p.ranges.x,luma); let hw=smoothstep(p.ranges.y,p.ranges.z,luma);
  return shadow*sw+mid*(1.0-sw-hw)+highlight*hw;
}
fn ueCombineSdr(linear:vec3f,p:UnrealSdrParameters)->vec3f {
  var balanced=linear;
  if(abs(p.whiteBalance.x-6500.0)>1e-8 || abs(p.whiteBalance.y)>1e-8){balanced=ueWhiteBalance(linear,p.whiteBalance);}
  var color=ueSrgbToAp1*balanced;
  let luma=dot(color,ueAp1Luma);
  // Original black computes 0/0 chroma then a zero expansion weight. WGSL has
  // no defined NaN propagation: choose the exact continuous zero-energy limit.
  var amount=0.0;
  if(luma!=0.0){let chroma=color/luma-1.0;amount=(1.0-exp2(-4*dot(chroma,chroma)))*(1.0-exp2(-4*p.filmB.z*luma*luma));}
  let wide=transpose(mat3x3f(vec3f(.5441691,.2395926,.1666943),vec3f(.2394656,.7021530,.0583814),vec3f(-.0023439,.0361834,1.0552183)));
  color=mix(color,((ueXyzToAp1*wide)*ueAp1ToSrgb)*color,amount);
  color=ueColorCorrectAll(color,p);
  let blue=transpose(mat3x3f(vec3f(.9404372683,-.0183068787,.0778696104),vec3f(.0083786969,.8286599939,.1629613092),vec3f(.0005471261,-.0008833746,1.0003362486)));
  let blueInv=transpose(mat3x3f(vec3f(1.06318,.0233956,-.0865726),vec3f(-.0106337,1.20632,-.19569),vec3f(-.000590887,.00105248,.999538)));
  let ap0ToAp1=ueXyzToAp1*ueAp0ToXyz; let ap1ToAp0=ueXyzToAp0*ueAp1ToXyz;
  color=mix(color,(ap0ToAp1*(blue*ap1ToAp0))*color,p.filmB.y);
  color=mix(color,ueFilmToneMap(color,p.filmA,p.filmB.x),p.filmB.w);
  color=mix(color,(ap0ToAp1*(blueInv*ap1ToAp0))*color,p.filmB.y);
  var film=max(vec3f(0),ueAp1ToSrgb*color);
  film=p.polynomial.x*(film*film)+p.polynomial.y*film+p.polynomial.z;
  film=mix(film*p.colorScale.rgb,p.overlay.rgb,p.overlay.a);
  film=pow(max(vec3f(0),film),vec3f(p.whiteBalance.w));
  return ueLinearToSrgb(film)/1.05;
}

@group(1) @binding(0) var<uniform> ueSettings:UnrealSdrParameters;
@vertex fn displayVertexMain(@location(0) position:vec2f)->@builtin(position) vec4f {return vec4f(position,0,1);}
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
 let xy=vec2u(pixel.xy);let uvw=vec3f(f32(xy.x%32u),f32(xy.y),f32(xy.x/32u))/31.0;
 return vec4f(ueCombineSdr(ueLogToLin(uvw)-ueLogToLin(vec3f(0)),ueSettings),0);
}
