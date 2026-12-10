// Numerical integration's concrete production field boundary. All three
// consumers(primary,secondary,BSM) use the accepted globally fixed paired field.
fn cloudFieldPoint(position:CloudPosition)->CloudWorldPoint {return cloudMappedPoint(position);}
fn cloudFieldWeather(point:CloudWorldPoint,mip:f32)->CloudWeatherSample {return cloudWorldWeather(point,mip);}
fn cloudFieldMedia(position:CloudPosition,weather:CloudWeatherSample,point:CloudWorldPoint,mip:f32,jitter:f32)->CloudMediaSample {return cloudWorldMedia(weather,point,mip,jitter);}
fn cloudFieldPlaneRemainder(position:CloudPosition,normal:vec3f,period:f32)->f32 {return cloudPositionPlaneRemainder(position,normal,period);}
