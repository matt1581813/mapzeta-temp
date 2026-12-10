// Keep the first two march steps on the current Bayer ray. At 1440p and a 91? horizontal
// field of view, even the coarsest 24-pixel distant lattice spans only 1.2 m at the join.
// Both intervals use the same physical medium. Terrain depth edges retain the full target ray.
const WEATHER_SPLIT_METRES=2.*WEATHER_MIN_STEP;
struct WeatherDistantOutput { @location(0) color:vec4f, @location(1) depth:vec4f }
// Independent ranges shorten the serial path of grazing rays. Their lengths follow the same
// perspective step rule as the near marcher. Short intervals occupy only the first few rows.
fn integratedSteps(t:f32)->f32 {
    let knee=(WEATHER_MAX_STEP-WEATHER_MIN_STEP)/WEATHER_STEP_GROWTH;
    return log(1.+(WEATHER_STEP_GROWTH/WEATHER_MIN_STEP)*min(t,knee))/WEATHER_STEP_GROWTH+max(0.,t-knee)/WEATHER_MAX_STEP;
}
fn stepDistance(steps:f32)->f32 {
    let knee=log(WEATHER_MAX_STEP/WEATHER_MIN_STEP)/WEATHER_STEP_GROWTH;
    return (WEATHER_MIN_STEP/WEATHER_STEP_GROWTH)*(exp(WEATHER_STEP_GROWTH*min(steps,knee))-1.)+WEATHER_MAX_STEP*max(0.,steps-knee);
}
@fragment fn distantWeatherFragment(@builtin(position) low:vec4f)->WeatherDistantOutput {
    let rows=u32(ceil(cloudView.viewport.y/cloudView.photometry.w));
    let band=u32(low.y)/rows;
    let loc=vec2f(floor(low.x),f32(u32(low.y)%rows));
    let pixel=min(loc*cloudView.photometry.w+cloudBayer.offsetSlice.xy,cloudView.viewport.xy-1.)+.5+cloudBayer.jitterPixels;
    // Cached directions are on a stable lattice. Depth and ray inversion both use raster pixels.
    var ray=cloudSceneRay(pixel);
    ray.enter=max(ray.enter,WEATHER_SPLIT_METRES);
    let first=integratedSteps(ray.enter);
    let budget=max(0.,integratedSteps(max(ray.enter,ray.end))-first);
    let count=u32(clamp(ceil(budget/28.),1.,cloudView.viewport.w));
    if(band>=count){return WeatherDistantOutput(vec4f(0.),vec4f(0.));}
    if(band>0u){ray.enter=stepDistance(first+budget*f32(band)/f32(count));}
    if(band+1u<count){ray.end=stepDistance(first+budget*f32(band+1u)/f32(count));}
    let signal=cloudEvaluateLayerForRay(ray,pixel,i32(cloudBayer.offsetSlice.z));
    return WeatherDistantOutput(signal.color,vec4f(max(0.,signal.front)*.001*signal.color.a,max(0.,ray.truncatedLimit)*.001,select(0.,1.,ray.truncatedLimit>=0.),0.));
}
