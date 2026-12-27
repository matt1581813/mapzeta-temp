// Derived from Unreal Engine 5.7.4. Copyright Epic Games, Inc. All Rights Reserved.
// Internal project/team build; Unreal Engine EULA applies.
// exposure.x: radiance multiplier; exposure.y: per-frame blue-noise offset in [0,1).
struct UnrealDisplayParameters {exposure:vec4f};
@group(1) @binding(0) var<uniform> ueDisplay:UnrealDisplayParameters;
@group(2) @binding(0) var hdrSceneColor:texture_2d<f32>;
@group(2) @binding(1) var colorLut:texture_2d<f32>;
@group(2) @binding(2) var blueNoise:texture_2d<f32>;
@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[index],0,1);}
fn ueLutLoad(p:vec3i)->vec3f {return textureLoad(colorLut,vec2i(p.x+p.z*32,p.y),0).rgb;}
fn ueLookup(color:vec3f)->vec3f {
 const black:f32=0.00266941097;
 const invRange:f32=1.0/14.0;
 const bias:f32=0.610726966;
 let encoded=clamp(log2(color+black)*invRange+bias,vec3f(0),vec3f(1));
 // Equivalent coordinates to UE's UVW=encoded*31/32+.5/32. Explicit loads
 // avoid slice bleeding and do not require a 3D render attachment or sampler.
 let position=encoded*31.0;let lo=vec3i(floor(position));let hi=min(lo+vec3i(1),vec3i(31));let t=fract(position);
 let a=mix(ueLutLoad(lo),ueLutLoad(vec3i(hi.x,lo.y,lo.z)),t.x);
 let b=mix(ueLutLoad(vec3i(lo.x,hi.y,lo.z)),ueLutLoad(vec3i(hi.x,hi.y,lo.z)),t.x);
 let c=mix(ueLutLoad(vec3i(lo.x,lo.y,hi.z)),ueLutLoad(vec3i(hi.x,lo.y,hi.z)),t.x);
 let d=mix(ueLutLoad(vec3i(lo.x,hi.y,hi.z)),ueLutLoad(hi),t.x);
 return mix(mix(a,b,t.y),mix(c,d,t.y),t.z)*1.05;
}
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
 let source=textureLoad(hdrSceneColor,vec2i(pixel.xy),0);
 if(source.a<=0.0){return vec4f(0);}
 let color=max(source.rgb/source.a*ueDisplay.exposure.x,vec3f(0));
 // MapZeta,2026-10-31:UNORM8 rounding otherwise collapses smooth dark
 // atmosphere gradients into visible contour bands, so add +-half-LSB noise
 // after the display transform and before the premultiplied write.
 // Codex,2026-11-07:interleaved gradient noise had a fixed diagonal lattice
 // that read as a grid in near-black gradients. A 64x64 blue-noise table has
 // no lattice; the per-frame golden-ratio offset makes each pixel's sequence
 // low-discrepancy in time so the grain averages out. Applied after TAA, it
 // never enters temporal history.
 let display=clamp(ueLookup(color),vec3f(0),vec3f(1));
 let rank=textureLoad(blueNoise,vec2i(pixel.xy)&vec2i(63),0).r*(255.0/256.0)+.5/256.0;
 let noise=fract(rank+ueDisplay.exposure.y)-.5;
 return vec4f(clamp(display+vec3f(noise/255.0),vec3f(0),vec3f(1))*source.a,source.a);
}
