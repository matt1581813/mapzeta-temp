struct StudentWeights {
    first: array<mat4x4f,96>, second: array<mat4x4f,144>, last: array<mat4x4f,24>,
    bias0: array<vec4f,12>, bias1: array<vec4f,12>, bias2: array<vec4f,2>,
}
@group(0) @binding(3) var<storage,read> weights: StudentWeights;
struct Prediction {sun:vec4f,sky:vec4f,}
fn studentPredict(f:LightingFeatures)->Prediction {
    var a:array<vec4f,12>;
    var b:array<vec4f,12>;
    var out:array<vec4f,2>;
    for(var o=0u;o<12u;o++){
        var acc=weights.bias0[o];
        for(var i=0u;i<8u;i++){acc+=weights.first[o*8u+i]*f.groups[i];}
        a[o]=max(vec4f(0.),acc);
    }
    for(var o=0u;o<12u;o++){
        var acc=weights.bias1[o];
        for(var i=0u;i<12u;i++){acc+=weights.second[o*12u+i]*a[i];}
        b[o]=max(vec4f(0.),acc);
    }
    for(var o=0u;o<2u;o++){
        var acc=weights.bias2[o];
        for(var i=0u;i<12u;i++){acc+=weights.last[o*12u+i]*b[i];}
        out[o]=1./(1.+exp(-acc));
    }
    return Prediction(out[0],out[1]);
}
fn studentLightingTargets(p:vec3f,h:f32,m:vec2f)->LightingTargets {
    let pred=studentPredict(lightingFeatures(p,h,m));
    // cloudSource uses only the four transmissions and three visibility bands.
    return LightingTargets(0.,pred.sun,pred.sky.xyz);
}

