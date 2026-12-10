struct SegmentFeatures {
    groups: array<vec4f,7>,
    coarseTau: f32,
    distanceKm: f32,
}
fn segmentFeatures(p: vec3f, emitter: vec3f, m: vec2f, mist: f32) -> SegmentFeatures {
    let delta = emitter - p;
    let metres = length(delta);
    let km = metres * .001;
    var f: SegmentFeatures;
    var sigma: array<f32,8>;
    var column: array<f32,4>;
    var total = 0.;
    for (var i=0u; i<8u; i++) {
        let q = p + ((f32(i)+.5)*.125) * delta;
        let cell = coarse(q,heightOf(q));
        sigma[i] = cell.r;
        total += cell.r;
        column[i/2u] += cell.g;
    }
    f.coarseTau = total*(.125*km);
    f.distanceKm = km;
    f.groups[0] = vec4f(sigma[0],sigma[1],sigma[2],sigma[3])*.10;
    f.groups[1] = vec4f(sigma[4],sigma[5],sigma[6],sigma[7])*.10;
    f.groups[2] = log2(1.+.5*vec4f(column[0],column[1],column[2],column[3]))*.14;
    f.groups[3] = vec4f(delta/max(metres,.001),log2(1.+km)*.22);
    f.groups[4] = vec4f(heightOf(p)*.0001,heightOf(emitter)*.0001,m*100.);
    f.groups[5] = vec4f(mist*4000.,(1.-v.weather.y)*25.,flash.optics.x*.5,v.source.w-4.);
    f.groups[6] = vec4f(log2(1.+f.coarseTau)*.15,km*.05556,
        .10*(sigma[0]+sigma[7]),.1*abs(sigma[0]-sigma[7]));
    return f;
}
