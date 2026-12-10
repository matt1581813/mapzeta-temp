// Derived from Unreal Engine 5.7.4. Copyright Epic Games, Inc. All Rights Reserved.
// Internal project/team build; Unreal Engine EULA applies.

@group(1) @binding(0) var<uniform> ueSettings:UnrealSdrParameters;
@vertex fn displayVertexMain(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[index],0,1);}
@fragment fn displayFragmentMain(@builtin(position) pixel:vec4f)->@location(0) vec4f {
 let xy=vec2u(pixel.xy);let uvw=vec3f(f32(xy.x%32u),f32(xy.y),f32(xy.x/32u))/31.0;
 return vec4f(ueCombineSdr(ueLogToLin(uvw)-ueLogToLin(vec3f(0)),ueSettings),0);
}
