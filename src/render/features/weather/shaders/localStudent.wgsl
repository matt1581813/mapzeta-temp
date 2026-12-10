struct LocalWeights {
    first: array<mat4x4f,28>,
    bias: array<vec4f,4>,
    gain: array<vec4f,4>,
    offset: array<vec4f,4>,
    lastBias: vec4f,
}
@group(0) @binding(5) var<uniform> localWeights: LocalWeights;
fn localDepth(f: SegmentFeatures) -> f32 {
    var correction = localWeights.lastBias.xy;
    for (var o=0u; o<4u; o++) {
        var hidden = localWeights.bias[o];
        for (var j=0u; j<7u; j++) {
            hidden += localWeights.first[o*7u+j]*f.groups[j];
        }
        hidden = max(vec4f(0.),hidden);
        correction += vec2f(dot(hidden,localWeights.gain[o]),dot(hidden,localWeights.offset[o]));
    }
    // The finite-ray quadrature supplies the scale; the learned residual handles
    // footprint smoothing and long intervals crossing narrow banks between probes.
    return clamp(f.coarseTau*(1.+clamp(correction.x,-.95,2.))
        + min(f.distanceKm,4.)*clamp(correction.y,-2.,2.),0.,115.);
}
fn localSegment(p: vec3f, emitter: vec3f, m: vec2f, mist: f32) -> f32 {
    return localDepth(segmentFeatures(p,emitter,m,mist));
}
