@group(2) @binding(19) var distantWeather:texture_2d_array<f32>;
struct FarObservation { color: vec4f, guide: vec4f }
fn farObservation(pixel:vec2f)->FarObservation {
    let stride=cloudView.photometry.w;
    let pitch=stride*.125;
    let spacing=i32(cloudBayer.offsetSlice.w);
    let origin=3%spacing;
    let first=(f32(origin)+.5)*pitch;
    let dims=vec2i(textureDimensions(distantWeather));
    let stepSize=pitch*f32(spacing);
    let last=(dims*8-1-origin)/spacing;
    let edge=cloudView.viewport.xy-.5;
    let interior=floor((edge-first)/stepSize);
    let knot=first+interior*stepSize;
    // The last distant rays land on the clamped film edge, even on odd-sized targets.
    let fine=select((pixel-first)/stepSize,interior+(pixel-knot)/max(edge-knot,vec2f(.0001)),
                    (pixel>knot) & (interior<vec2f(last)));
    if(spacing==8){
        let uv=(clamp(fine,vec2f(0.),vec2f(last))+.5)/vec2f(dims);
        return FarObservation(textureSampleLevel(distantWeather,contextSampler,uv,54,0.),
                              textureSampleLevel(distantWeather,contextSampler,uv,55,0.));
    }
    let f=fract(fine);
    var sum=FarObservation(vec4f(0.),vec4f(0.));
    for(var y=0;y<2;y++){for(var x=0;x<2;x++){
        let id=origin+spacing*clamp(vec2i(floor(fine))+vec2i(x,y),vec2i(0),last);
        let slot=2*((id.x&7)+8*(id.y&7));
        let w=select(1.-f.x,f.x,x!=0)*select(1.-f.y,f.y,y!=0);
        sum.color+=w*textureLoad(distantWeather,id/8,slot,0);
        sum.guide+=w*textureLoad(distantWeather,id/8,slot+1,0);
    }}
    return sum;
}
@fragment fn nearWeatherFragment(@builtin(position) low:vec4f)->CloudBayerOutput {
    let pixel=min(floor(low.xy)*4.+cloudBayer.offsetSlice.xy,cloudView.viewport.xy-1.)+.5;
    var ray=cloudSceneRay(pixel);
    let limit=ray.truncatedLimit;
    let observed=farObservation(pixel-cloudBayer.jitterPixels);
    let guide=observed.guide;
    // On a continuous opaque surface adjacent rays share their far segment. At depth edges
    // the full target ray is needed to keep clouds behind mountains and silhouettes.
    let depthEdge=select(guide.b>.001, guide.b<.999 || abs(guide.g*1000.-limit)>max(40.,.015*limit),limit>=0.);
    let local=ray.end<=WEATHER_SPLIT_METRES || depthEdge;
    if(!local){ray.end=WEATHER_SPLIT_METRES;}
    let near=cloudEvaluateLayerForRay(ray,pixel,i32(cloudBayer.offsetSlice.z));
    if(local){return CloudBayerOutput(near.color,near.front,limit);}
    let far=observed.color;
    let color=near.color+(1.-near.color.a)*far;
    var front=near.front;
    if(front<0. && far.a>0.){front=1000.*guide.r/far.a;}
    return CloudBayerOutput(color,front,limit);
}
