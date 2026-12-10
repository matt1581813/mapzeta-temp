// Bind-free hooks for the standalone regional cloud kernels and reference probes.
fn cloudUsesGlobalMap()->bool {return false;}
fn cloudFieldOrdinaryGlobal()->bool {return false;}
fn cloudSatelliteLiquidAt(height:f32)->bool {return false;}
fn cloudFieldLayerThickness()->vec4f {return vec4f(0);}
fn cloudFieldSunMedia(position:CloudPosition,weather:CloudWeatherSample,point:CloudWorldPoint,mip:f32,jitter:f32)->CloudMediaSample {
 return cloudFieldMedia(position,weather,point,mip,jitter);
}
fn cloudFieldLayers()->vec4f {return cloudParameters.rows[18];}
fn cloudFieldInGap(height:f32)->bool {return cloudInsideLayerIntervals(height);}
fn cloudFieldOpticalPoint(position:CloudPosition)->CloudWorldPoint {return cloudFieldPoint(position);}
fn cloudFieldColumn(point:CloudWorldPoint,mip:f32)->vec4f {return vec4f(0);}
fn cloudFieldColumnWeather(point:CloudWorldPoint,mip:f32,column:vec4f)->CloudWeatherSample {return cloudFieldWeather(point,mip);}
fn cloudFieldLocalShadowWeight()->f32 {return 1.0;}
fn cloudGlobalEmptySegment(origin:CloudPosition,direction:vec3f,length:f32,mip:f32)->bool {return false;}
fn cloudGlobalRelief(point:CloudWorldPoint,light:vec3f,mip:f32)->vec2f {return vec2f(0,1);}
