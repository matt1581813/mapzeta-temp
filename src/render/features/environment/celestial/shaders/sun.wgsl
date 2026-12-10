// Physical body shading from accepted Cesium (Apache-2.0).
struct SunView {
  rayRight:vec4f,
  rayUp:vec4f,
  rayForward:vec4f,
  observerScaled:vec4f,
  inverseRadii:vec4f,
  directionCosRadius:vec4f,
  radianceScale:vec4f,
};
@group(1) @binding(0) var<uniform> sunView:SunView;
struct SunVertexOutput {
  @builtin(position) position:vec4f,
  @location(0) clipXY:vec2f,
};
@vertex fn sunVertexMain(@builtin(vertex_index) index:u32)->SunVertexOutput {
  let positions=array<vec2f,3>(vec2f(-1.0,-1.0),vec2f(3.0,-1.0),vec2f(-1.0,3.0));let position=positions[index];
  var output:SunVertexOutput;
  // Background depth for the admitted perspective Reverse-Z view.
  output.position=vec4f(position,0.0,1.0);
  output.clipXY=position;
  return output;
}
@fragment fn sunFragmentMain(input:SunVertexOutput)->@location(0) vec4f {
  let ray=normalize(sunView.rayForward.xyz + input.clipXY.x*sunView.rayRight.xyz + input.clipXY.y*sunView.rayUp.xyz);
  let chordRadius=sqrt(max(0.0,2.0*(1.0-sunView.directionCosRadius.w)));
  let distance=length(ray-sunView.directionCosRadius.xyz)-chordRadius;
  let halfPixel=max(0.5*length(vec2f(dpdx(distance),dpdy(distance))),1.0e-7);
  let coverage=1.0-smoothstep(-halfPixel,halfPixel,distance);
  if (coverage<=0.0) { discard; }
  // Solve in ellipsoid-scaled coordinates. Projection/high-low world positions
  // are not reconstructed here, and no depth texture is sampled as an attachment.
  let origin=sunView.observerScaled.xyz;
  let scaledRay=ray*sunView.inverseRadii.xyz;
  let a=dot(scaledRay,scaledRay);
  let b=dot(origin,scaledRay);
  let c=dot(origin,origin)-1.0;
  let discriminant=b*b-a*c;
  if (a>0.0 && discriminant>=0.0 && -b+sqrt(max(discriminant,0.0))>0.0) { discard; }
  // Caller supplies scene-scaled linear radiance and frame-frozen pre-exposure.
  return vec4f(sunView.radianceScale.rgb*sunView.radianceScale.w*coverage,coverage);
}
