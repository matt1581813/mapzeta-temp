// Original Cesium native/compatibility display math,64-byteABI (Apache-2.0).
struct HdrDisplayParameters {colorBalance:vec4f, options:vec4f, exposureGamma:vec4f, white:vec4f,};
@group(1) @binding(0) var<uniform> hdrDisplay:HdrDisplayParameters;
@group(2) @binding(0) var hdrSceneColor:texture_2d<f32>;
@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[index],0,1);}
fn displayLinearToSrgb(value: vec3<f32>) -> vec3<f32> {
  return select(1.055 * pow(value, vec3<f32>(1.0 / 2.4)) - 0.055,
    12.92 * value, value <= vec3<f32>(0.0031308));
}

fn cesiumToneMap(color:vec3f,toneOperator:u32,white:vec3f)->vec3f {
  if(toneOperator==0u){return color/(vec3f(1.0)+color);}
  if(toneOperator==1u){return color*(vec3f(1.0)+color/white)/(vec3f(1.0)+color);}
  if(toneOperator==2u){
    let a=0.22; let b=0.30; let c=0.10; let d=0.20; let e=0.01; let f=0.30;
    let w=11.2;
    let mapped=(color*(a*color+c*b)+d*e)/(color*(a*color+b)+d*f)-e/f;
    let whiteScale=(w*(a*w+c*b)+d*e)/(w*(a*w+b)+d*f)-e/f;
    return mapped/whiteScale;
  }
  if(toneOperator==3u){
    return clamp((color*(color+0.065)-vec3f(0.0001))/(color*(0.985*color+0.433)+0.238),vec3f(0.0),vec3f(1.0));
  }
  let x=min(color.r,min(color.g,color.b));
  let offset=select(0.04,x-6.25*x*x,x<0.08);
  var neutral=color-offset;
  let peak=max(neutral.r,max(neutral.g,neutral.b));
  let start=0.8-0.04;
  if(peak<start){return neutral;}
  let d=1.0-start;
  let newPeak=1.0-d*d/(peak+d-start);
  neutral*=newPeak/peak;
  let g=1.0-1.0/(0.15*(peak-newPeak)+1.0);
  return mix(neutral,vec3f(newPeak),g);
}

@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
  let source=textureLoad(hdrSceneColor,vec2i(pixel.xy),0);
  if(hdrDisplay.options.z>0.5) {
    if(source.a<=0.0){return vec4f(0.0);}
    // Adapt the engine's premultiplied attachment to Cesium's straight RGB display contract.
    let color=(source.rgb/source.a)*hdrDisplay.exposureGamma.x;
    var mapped=cesiumToneMap(color,u32(hdrDisplay.options.w),hdrDisplay.white.rgb);
    if(hdrDisplay.exposureGamma.z>0.0){
      let y=dot(mapped,vec3f(.2126,.7152,.0722));
      let peak=max(mapped.r,max(mapped.g,mapped.b));
      let chroma=(peak-min(mapped.r,min(mapped.g,mapped.b)))/max(peak,1e-5);
      let neutralWeight=hdrDisplay.exposureGamma.z*(1.-smoothstep(.34,.67,chroma));
      let weight=neutralWeight*smoothstep(.035,.16,y);
      // Roll the lift off before white. A warm silver lining keeps its colour
      // while a broad, moderately lit cloud face approaches a cool daylight white.
      let headroom=clamp(1.-y,0.,1.);
      let warmth=smoothstep(.03,.30,(mapped.r-mapped.b)/max(peak,1e-5));
      let whitePoint=vec3f(.968,1.,1.079);
      mapped=mix(mapped,y*whitePoint,.84*weight*(1.-smoothstep(.63,.90,y)));
      mapped*=1.+(1.45+.65*warmth)*weight*headroom*headroom;
      // Shape the post-adaptation cloud tones together in RGB. Broad lit faces
      // get a gentler lift than shaded faces, tapering out at the silver lining.
      let gradedY=dot(mapped,vec3f(.2126,.7152,.0722));
      let shadowLift=.33*(1.-smoothstep(.27,.51,gradedY));
      let faceLift=(.03+.035*smoothstep(.58,.70,gradedY))*(1.-smoothstep(.71,.81,gradedY));
      mapped*=1.+neutralWeight*smoothstep(.035,.13,gradedY)*(shadowLift+faceLift);
    }
    // Native PostProcessStage writes UNORM straight color. Preserve that range
    // conversion before adapting to this engine's premultiplied presentation.
    let encoded=clamp(pow(mapped,vec3f(hdrDisplay.exposureGamma.y)),vec3f(0.0),vec3f(1.0));
    return vec4f(encoded*source.a,source.a);
  }
  let exposed=source.rgb*hdrDisplay.colorBalance.rgb;
  var mapped=exposed/(vec3f(max(source.a,1.0e-20))+exposed);
  if(hdrDisplay.options.y>0.5) {
    let luminance=dot(mapped,vec3f(.2126,.7152,.0722));
    mapped=max(mix(vec3f(luminance),mapped,hdrDisplay.colorBalance.w),vec3f(0.0));
    mapped/=max(1.0,max(mapped.x,max(mapped.y,mapped.z)));
    mapped=pow(mapped,vec3f(hdrDisplay.options.x));
  }
  return vec4f(displayLinearToSrgb(mapped)*source.a,source.a);
}
