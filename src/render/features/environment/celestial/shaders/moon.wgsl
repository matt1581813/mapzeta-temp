// Physical body shading from accepted Cesium (Apache-2.0).
struct MoonView {
  rayRight:vec4f, rayUp:vec4f, rayForward:vec4f,
  observerScaled:vec4f, inverseRadii:vec4f,
  moonOrigin:vec4f, moonRight:vec4f, moonUp:vec4f, moonForward:vec4f,
  lightDirection:vec4f, lightColor:vec4f, geodeticScale:vec4f,
};
@group(1) @binding(0) var<uniform> moonView:MoonView;
@group(2) @binding(0) var moonTexture:texture_2d<f32>;
@group(2) @binding(1) var moonSampler:sampler;
struct MoonVertexOutput { @builtin(position) position:vec4f, @location(0) clipXY:vec2f };
@vertex fn moonVertexMain(@builtin(vertex_index) index:u32)->MoonVertexOutput {
  let positions=array<vec2f,3>(vec2f(-1.0,-1.0),vec2f(3.0,-1.0),vec2f(-1.0,3.0));let position=positions[index];
  var output:MoonVertexOutput;
  output.position=vec4f(position,0.0,1.0); output.clipXY=position; return output;
}
@fragment fn moonFragmentMain(input:MoonVertexOutput)->@location(0) vec4f {
  let ray=normalize(moonView.rayForward.xyz+input.clipXY.x*moonView.rayRight.xyz+input.clipXY.y*moonView.rayUp.xyz);
  let localRay=normalize(moonView.moonForward.xyz+input.clipXY.x*moonView.moonRight.xyz+input.clipXY.y*moonView.moonUp.xyz);
  let origin=moonView.moonOrigin.xyz;
  // Cross-product form avoids subtracting two large, nearly equal squares.
  let crossDistance=cross(origin,localRay);
  let distance=length(crossDistance)-1.0;
  let halfPixel=max(0.5*length(vec2f(dpdx(distance),dpdy(distance))),1.0e-6);
  let coverage=1.0-smoothstep(-halfPixel,halfPixel,distance);
  let discriminant=1.0-dot(crossDistance,crossDistance);
  let projection=dot(origin,localRay);
  if (coverage<=0.0 || projection>=0.0) { discard; }
  let earthRay=ray*moonView.inverseRadii.xyz;
  let earthOrigin=moonView.observerScaled.xyz;
  let a=dot(earthRay,earthRay); let b=dot(earthOrigin,earthRay);
  let disc=b*b-a*(dot(earthOrigin,earthOrigin)-1.0);
  if (a>0.0 && disc>=0.0 && -b+sqrt(max(disc,0.0))>0.0) { discard; }
  // Shade fractional samples outside the geometric rim at the tangent.
  let normal=normalize((origin+(-projection-sqrt(max(discriminant,0.0)))*localRay)*moonView.geodeticScale.xyz);
  let uv=vec2f(atan2(normal.y,normal.x)/6.28318530718+0.5,asin(clamp(normal.z,-1.0,1.0))/3.14159265359+0.5);
  let albedo=textureSampleLevel(moonTexture,moonSampler,uv,0.0).rgb;
  let cosine=max(dot(normal,moonView.lightDirection.xyz),0.0);
  // Coverage stays independent of the lunar phase, including on the dark limb.
  return vec4f(albedo*moonView.lightColor.rgb*cosine*moonView.lightDirection.w*coverage,coverage);
}
