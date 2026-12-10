// Test-only coordinate/material boundary using the unchanged accepted planet
// sampler. The reference remains the independent original TSL algorithms.
fn cloudFieldPoint(position:CloudPosition)->CloudWorldPoint {
 let p=position.high+position.low;
 return CloudWorldPoint(p,normalize(p),length(p)-cloudParameters.rows[18].w,vec3f(0),vec3f(0));
}
fn cloudFieldWeather(point:CloudWorldPoint,mip:f32)->CloudWeatherSample {
 return cloudSampleWeather(cloudGlobeUv(point.delta),point.height,mip);
}
fn cloudFieldMedia(position:CloudPosition,weather:CloudWeatherSample,point:CloudWorldPoint,mip:f32,jitter:f32)->CloudMediaSample {
 return cloudSampleMedia(weather,point.delta,cloudGlobeUv(point.delta),mip,jitter);
}
fn cloudFieldPlaneRemainder(position:CloudPosition,normal:vec3f,period:f32)->f32 {
 let value=dot(position.high+position.low,normal);return value-period*floor(value/period);
}
