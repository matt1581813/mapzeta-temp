// Fixed fork phaseFunction.ts/marchClouds.ts,MIT,2024 Shota Matsuda.
const CLOUD_INV_PI:f32=0.3183098861837907;
const CLOUD_INV_PI4:f32=0.07957747154594767;
struct CloudRadianceUniforms {rows:array<vec4f,9>}
@group(1) @binding(2) var<uniform> cloudRadiance:CloudRadianceUniforms;
fn cloudHenyeyGreenstein(g:vec2f,cosine:f32)->vec2f {
 let gg=g*g;return CLOUD_INV_PI4*(1.0-gg)/max(vec2f(1.0e-7),pow(gg+1.0-2.0*g*cosine,vec2f(1.5)));
}
fn cloudDraine(cosine:f32,g:f32,a:f32)->f32 {
 let gg=g*g;return (1.0-gg)*(1.0+a*cosine*cosine)/(4.0*(1.0+a*(2.0*gg+1.0)/3.0)*ATM_PI*pow(1.0+gg-2.0*g*cosine,1.5));
}
fn cloudPhase(cosine:f32,attenuation:f32)->f32 {
 let p=cloudRadiance.rows;
 if(p[4].y!=0.0){return mix(cloudHenyeyGreenstein(vec2f(.988176691700256*attenuation),cosine).x,cloudDraine(cosine,.5556712547839497*attenuation,21.995520856274638),.4819554318404214);}
 let hg=cloudHenyeyGreenstein(vec2f(p[3].z,p[3].w)*attenuation,cosine);
 return dot(hg,vec2f(1.0-p[4].x,p[4].x));
}
fn cloudMultipleScattering(opticalDepth:f32,cosine:f32)->f32 {
 var sum=0.0;var attenuation=1.0;
 for(var octave=0u;octave<u32(cloudRadiance.rows[3].y);octave++){
  sum+=exp(-opticalDepth*attenuation)*attenuation*cloudPhase(cosine,attenuation);attenuation*=.5;
 }
 return sum;
}
