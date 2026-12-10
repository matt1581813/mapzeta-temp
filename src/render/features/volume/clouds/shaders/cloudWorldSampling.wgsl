// World-field adapter for the accepted MIT cloud sampler (Shota Matsuda,2024).
// Only low-frequency globe direction may use a large radial position. Height
// and repeat phase consume the separate radial height/camera-relative delta.
struct CloudCoordinates { rows:array<vec4f,9> }
@group(3) @binding(0) var<uniform> cloudCoordinates:CloudCoordinates;
fn cloudWorldDelta(high:vec3f,low:vec3f)->vec3f {
 let c=cloudCoordinates.rows;
 return ((high-c[1].xyz)+(low-c[2].xyz))*c[0].xyz;
}
fn cloudPairPhase(value:vec2f,repeat:f32,offset:f32)->f32 {
 let phase=cloudPairAdd(cloudPairMultiply(value,vec2f(repeat,0)),vec2f(offset,0));
 return fract(fract(phase.x)+phase.y);
}
struct CloudWorldPoint {delta:vec3f,normal:vec3f,height:f32,shapePhase:vec3f,detailPhase:vec3f}
// Mapped-metre ray positions retain both components for all primary,secondary
// and SVS work. Their own fixed world cell remains the field anchor.
fn cloudPositionFromEcef(high:vec3f,low:vec3f)->CloudPosition {
 let c=cloudCoordinates.rows;return cloudPositionFromEcefWithMapping(high,low,c[0].xyz,c[8].xyz);
}
fn cloudPositionOffset(origin:CloudPosition,direction:vec3f,distance:f32)->CloudPosition {
 var point=origin;
 for(var i=0u;i<3u;i++){
  let step=cloudPairMultiply(vec2f(direction[i],0),vec2f(distance,0));
  let pair=cloudPairAdd(vec2f(origin.high[i],origin.low[i]),step);
  point.high[i]=pair.x;point.low[i]=pair.y;
 }
 return point;
}
fn cloudPositionPlaneRemainder(point:CloudPosition,normal:vec3f,period:f32)->f32 {
 let value=cloudPositionDot(point,normal);let quotient=value.x/period;
 let residual=fma(-quotient,period,value.x)+value.y;
 // Floored mod of the two-component dot, including negative world octants.
 return fract(fract(quotient)+residual/period)*period;
}
fn cloudMappedPoint(position:CloudPosition)->CloudWorldPoint {
 let c=cloudCoordinates.rows;var mapped:array<vec2f,3>;
 var square=vec2f(0);var coarse=vec3f(0);var shape=vec3f(0);var detail=vec3f(0);
 for(var i=0u;i<3u;i++){
  mapped[i]=vec2f(position.high[i],position.low[i]);
  square=cloudPairAdd(square,cloudPairMultiply(mapped[i],mapped[i]));
  coarse[i]=mapped[i].x+mapped[i].y;
  shape[i]=cloudPairPhase(mapped[i],c[6][i],cloudParameters.rows[14][i]);
  detail[i]=cloudPairPhase(mapped[i],c[7][i],cloudParameters.rows[16][i]);
 }
 // A world point's own fixed high/low cell is the field anchor. Subtracting
 // GEO camera height from a huge radial increment cannot recover low clouds.
 let radius=vec2f(c[0].w,c[8].w);let height=cloudHeightFromSquare(square,radius);
 return CloudWorldPoint(vec3f(0),normalize(coarse),height,shape,detail);
}
fn cloudWorldPoint(high:vec3f,low:vec3f)->CloudWorldPoint {
 var point=cloudMappedPoint(cloudPositionFromEcef(high,low));
 point.delta=cloudWorldDelta(high,low);return point;
}
fn cloudWorldWeather(point:CloudWorldPoint,mipLevel:f32)->CloudWeatherSample {
 return cloudSampleWeather(cloudGlobeUv(point.normal),point.height,mipLevel);
}
fn cloudWorldMedia(weather:CloudWeatherSample,point:CloudWorldPoint,mipLevel:f32,jitter:f32)->CloudMediaSample {
 let p=cloudParameters;let height=weather.heightFraction;var density=weather.density;
 let normal=point.normal;let uv=cloudGlobeUv(normal);
 let evolution=-normal*length(p.rows[12].zw)*20000.0;
 var turbulence=vec3f(0);
 if(p.rows[22].y!=0.0){turbulence=p.rows[16].w*(textureSampleLevel(cloudTurbulence,cloudLinear,uv*p.rows[12].xy*p.rows[17].xy,0).rgb*2.0-1.0)*dot(density,cloudRemap4(height,vec4f(0.3),vec4f(0)));}
 let shapePosition=point.shapePhase+(evolution+turbulence)*p.rows[13].xyz;
 let shape=textureSampleLevel(cloudShape,cloudLinear,shapePosition,0).r;
 density=cloudRemap4(density,vec4f(1.0-shape)*p.rows[3],vec4f(1));
 if(p.rows[22].x!=0.0&&mipLevel*0.5+(jitter-0.5)*0.5<0.5){
  let detail=textureSampleLevel(cloudDetail,cloudLinear,point.detailPhase+turbulence*p.rows[15].xyz,0).r;
  var modifier=mix(vec4f(pow(detail,6.0)),vec4f(1.0-detail),cloudRemap4(height,vec4f(0.2),vec4f(0.4)));
  modifier=mix(vec4f(0),modifier,p.rows[4]);density=cloudRemap4(density*2.0,modifier*0.5,vec4f(1));
 }
 density=clamp(density*p.rows[2]*cloudLayerDensity(height),vec4f(0),vec4f(1));
 let sum=density.x+density.y+density.z+density.w;let scattering=sum*p.rows[13].w;
 return CloudMediaSample(density/sum,scattering,sum*p.rows[14].w+scattering,1.0);
}
