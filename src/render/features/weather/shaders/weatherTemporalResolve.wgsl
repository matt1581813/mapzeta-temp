// Retain an observed stationary sample on its stable pixel. Bayer samples and TAA
// jitter share that grid; moving geometry still goes through depth-tested repair.
fn resolveWeatherPixel(p:vec4f)->CloudResolveOutput {
    let pixel=vec2i(p.xy);
    let low=pixel/4;
    let fresh=all(resolveFullPixel(low)==pixel);
    let front=textureLoad(currentFront,low,0).r;
    let limit=textureLoad(currentTruncatedLimit,low,0).r;
    if(fresh && limit>=0.){return resolveOutput(textureLoad(currentColor,low,0),front,false,0.,0.);}
    // The following repair draw tests the actual weather shell and replaces all four
    // history outputs on a truncated target. Complete rays need no depth reconstruction here.
    let stableRaster=p.xy+temporal.jitter.xy*temporal.extentPhase.xy;
    // A complete centre does not imply its bilinear neighbours were unoccluded.
    // Fresh pixels use their actual ray; partial neighbours have no complete radiance to lend.
    var current:vec4f;
    if(fresh){current=textureLoad(currentColor,low,0);}
    else{current=resolveCurrentBilinear(resolveLowPosition(stableRaster),vec4f(0.));}
    let first=resolveOutput(current,front,true,select(0.,1.,fresh),0.);
    if(temporal.mapping.w<.5){return first;}
    if(temporal.rejection.y>.5){
        // Four transparent current neighbours on a stationary ray have no cloud
        // signal to denoise. Its fresh-sample confidence still follows the Bayer phase.
        if(limit<0. && front<0. && current.a==0.){return first;}
        let valid=textureLoad(historyComplete,pixel,0).rg;
        if(valid.r>.5 && valid.g>0.){
            let history=textureLoad(historyColor,pixel,0);
            let prior=textureLoad(historyMoments,pixel,0).rg;
            let count=valid.g*(255./31.);
            let alpha=select(select(.24,.10,temporal.rejection.y>1.5),.58,fresh);
            let moments=denoisingAccumulateMoments(DenoisingMoments(prior.x,prior.y),denoisingLuminance(current.rgb),(1.-alpha)/alpha);
            return resolveOutput(mix(history,current,alpha),front,true,min(8.,count+select(0.,1.,fresh)),moments.variance);
        }
        return first;
    }
    let stillEye=all(temporal.cameraHighDelta.xyz==vec3f(0.)) && all(temporal.cameraLowDelta.xyz==vec3f(0.));
    let motionRay=resolveRay(stableRaster);
    let originOffset=(temporal.inverseRotation*vec4f(motionRay.originEC,0.)).xyz;
    let delta=temporal.cameraHighDelta.xyz+temporal.cameraLowDelta.xyz+originOffset+motionRay.directionMapped*max(1.,front)/temporal.mapping.xyz;
    let clip=temporal.previousProjection*(temporal.previousRotation*vec4f(delta,1.));
    if(clip.w<=0.){return first;}
    let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5-temporal.jitter.zw;
    if(any(uv<vec2f(0.))||any(uv>=vec2f(1.))){return first;}
    let oldPixel=vec2i(uv*temporal.extentPhase.xy);
    let valid=textureLoad(historyComplete,oldPixel,0).rg;
    if(valid.r<.5 || valid.g==0.){return first;}
    let history=textureLoad(historyColor,oldPixel,0);
    let priorFront=textureLoad(historyFront,oldPixel,0).r;
    let prior=textureLoad(historyMoments,oldPixel,0).rg;
    let count=valid.g*(255./31.);
    if(!stillEye){
        if(front<0. || priorFront<0.){return first;}
        let historyRay=resolvePreviousRay(vec2f(oldPixel)+.5);
        let projected=resolveHistoryProjection(historyRay,priorFront,motionRay);
        if(!projected.valid || any(abs(projected.pixel-p.xy)>vec2f(1.5))){return first;}
        if(!fresh){return resolveOutput(mix(history,current,.20),projected.front,true,count*.85,prior.y);}
    }
    if(!fresh){return resolveOutput(history,priorFront,true,count,prior.y);}
    let localVariance=max(prior.y,.005);
    let innovation=denoisingLuminance(current.rgb)-prior.x;
    let confidence=denoisingInnovationConfidence(innovation,localVariance,3.);
    let weight=min(7.,count)*max(.30,confidence);
    let moments=denoisingAccumulateMoments(DenoisingMoments(prior.x,prior.y),denoisingLuminance(current.rgb),weight);
    return resolveOutput(mix(history,current,1./(weight+1.)),front,true,weight+1.,moments.variance);
}
