// LightningDirector writes positions in the density atlas's ellipsoid-mapped ENU metres.
struct Channel { a:vec4f, b:vec4f }
struct FlashNode { positionPower:vec4f, sizeKind:vec4f }
struct FlashRig {
    counts:vec4u, optics:vec4f, channels:array<Channel,64>, nodes:array<FlashNode,8>,
    low:vec4f, high:vec4f,
}
struct FlashView {
    proj:mat4x4f, inverseProj:mat4x4f, eyeToChart:mat4x4f, chartToEye:mat4x4f,
    eye:vec4f, film:vec4f, radiometry:vec4f,
}
@group(0) @binding(4) var<uniform> flash:FlashRig;
@group(0) @binding(6) var<uniform> film:FlashView;
@group(2) @binding(12) var opaqueColor:texture_2d<f32>;
@group(2) @binding(13) var sceneDepth:texture_depth_2d;
@group(2) @binding(9) var cloudFront:texture_2d<f32>;

fn hg(mu:f32,g:f32)->f32{
    let den=max(.001,1.+g*g-2.*g*mu);
    return (1.-g*g)/(12.56637*den*sqrt(den));
}
fn mediumAt(p:vec3f)->vec3f {
    let h=heightOf(p);
    let cell=coarse(p,h);
    let sigma=select(0.,cell.x*.001,h>=contextFloor());
    let rain=sigma*(1.-cell.z);
    var mist=0.;
    if(h<4200. && film.radiometry.y*v.weather.w>0.){
        let world=(v.up.xyz*6371000.+v.east.xyz*p.x+v.north.xyz*p.y)/69000.;
        let humidity=textureSampleLevel(noiseVolume,contextSampler,fract(world),0.).g;
        mist=film.radiometry.y*v.weather.w*(.000006+.000031*humidity+
            .00010*smoothstep(0.,.0011,rain))*exp(-max(0.,h)/990.);
    }
    return vec3f(sigma*cell.z,rain,mist);
}
struct FlashRay { origin:vec3f, dir:vec3f, limit:f32, pitch:f32 }
// Flash and resolved cloud fronts live on the display grid. Raw coverage and
// reverse-Z belong to the current raster; read the nearest matching surface.
fn flashDepthPixel(pixel:vec2f)->vec2i {
    return clamp(vec2i(floor(pixel+film.radiometry.zw)),vec2i(0),vec2i(film.film.xy)-1);
}
fn flashRay(pixel:vec2f)->FlashRay {
    let ndc=pixel/film.film.xy*vec2f(2.,-2.)+vec2f(-1.,1.);
    let zNear=film.inverseProj*vec4f(ndc,1.,1.);
    let near=zNear.xyz/zNear.w;
    let ortho=film.film.z>.5;
    let offset=select(vec3f(0.),vec3f(near.xy,0.),ortho);
    let scaled=(film.eyeToChart*vec4f(select(normalize(near),vec3f(0.,0.,-1.),ortho),0.)).xyz;
    let dir=normalize(scaled);
    let origin=film.eye.xyz+(film.eyeToChart*vec4f(offset,0.)).xyz;
    let ground=shell(origin,dir,0.);
    var limit=select(1e9,ground.x,ground.x>0.);
    let raster=flashDepthPixel(pixel);
    if(textureLoad(opaqueColor,raster,0).a>0.){
        let depth=textureLoad(sceneDepth,raster,0);
        let point=film.inverseProj*vec4f(ndc,depth,1.);
        if(point.w!=0.){limit=min(limit,length((film.eyeToChart*vec4f(point.xyz/point.w-offset,0.)).xyz));}
    }
    return FlashRay(origin,dir,limit,film.film.w);
}
@vertex fn flashScreen(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
    let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
    return vec4f(p[i],0.,1.);
}
fn flashLow()->vec3f{return flash.low.xyz-vec3f(6500.,6500.,4500.);}
fn flashHigh()->vec3f{return flash.high.xyz+vec3f(6500.,6500.,4500.);}
fn flashSpan(ray:FlashRay)->vec2f{
    let inv=1./ray.dir;
    let a=(flashLow()-ray.origin)*inv;let b=(flashHigh()-ray.origin)*inv;
    let first=min(a,b);let last=max(a,b);
    return vec2f(max(0.,max(first.x,max(first.y,first.z))),min(last.x,min(last.y,last.z)));
}
fn flashGuide(pixel:vec2i)->f32{
    let raster=flashDepthPixel(vec2f(pixel)+.5);
    let z=textureLoad(sceneDepth,raster,0);
    if(z>0. && textureLoad(opaqueColor,raster,0).a>0.){
        let ray=flashRay(vec2f(pixel)+.5);
        let span=flashSpan(ray);
        if(ray.limit<=span.x || span.y<=span.x){return -64.;}
        // Only foreground geometry can interrupt the flash. Distant ground at the horizon
        // sees the same emission as the adjacent sky and must share its guide domain.
        if(ray.limit<span.y){return -1.-log2(1.+z*1e7);}
    }
    return log2(1.+max(0.,textureLoad(cloudFront,pixel,0).r)*.001);
}
