// Test-only physical-model boundary for the original immutable cloud TSL.
// These are accepted MapZeta B T/sky pixels, not Bruneton textures. The cloud
// march/phase/BSM algorithms themselves remain the fixed fork source.
import {DataTexture,RGBAFormat,FloatType,NearestFilter,Vector3} from 'three';
import {Fn,uniform,texture,vec2,vec3,vec4,ivec2,float,max,sqrt,clamp,mix,If,struct} from 'three/tsl';
const splitStruct=struct({direct:'vec3',indirect:'vec3'},'MapZetaPhysicalSplit');
let state;
export function preparePhysicalSignals(lut){
 const owned=[],make=table=>{const value=new DataTexture(new Float32Array(table.values),table.width,table.height,RGBAFormat,FloatType);value.minFilter=value.magFilter=NearestFilter;value.needsUpdate=true;owned.push(value);return texture(value);};
 state={p:lut.parameters,T:make(lut.transmittance),sky:make(lut.sky),color:uniform(new Vector3(1,1,1)),lux:uniform(1)};
 return {setLight(light){state.color.value.set(...light.color);state.lux.value=light.lux;},destroy(){for(const value of owned)value.dispose();}};
}
// TSL's chained factor.mix(a,b) puts the receiver last. Explicit mix(a,b,t)
// preserves ordinary bilinear interpolation at this physical-signal boundary.
function sample(table,uv){const size=table.value.image,xy=clamp(uv,0,1).mul(vec2(size.width-1,size.height-1)).toConst(),a=xy.floor().toConst(),b=a.add(1).min(vec2(size.width-1,size.height-1)).toConst(),f=xy.fract().toConst();return mix(mix(table.load(ivec2(a)).rgb,table.load(ivec2(b.x,a.y)).rgb,f.x),mix(table.load(ivec2(a.x,b.y)).rgb,table.load(ivec2(b)).rgb,f.x),f.y);}
function signals(point,light){const p=state.p,r=point.length().toConst(),h=r.sub(p.bottomRadius).max(0).toConst(),mu=point.dot(light).div(r).toConst(),rho=sqrt(h.mul(h.add(2*p.bottomRadius))).toConst(),H=Math.sqrt(p.atmosphereHeight*(2*p.bottomRadius+p.atmosphereHeight)),top=p.bottomRadius+p.atmosphereHeight,d=sqrt(max(0,r.mul(r).mul(mu.mul(mu)).add(float(top).sub(r).mul(float(top).add(r))))).sub(r.mul(mu)),dmin=float(top).sub(r),uv=vec2(d.sub(dmin).div(rho.add(H).sub(dmin).max(1e-6)),rho.div(H)),T=vec3(0).toVar();If(mu.greaterThanEqual(rho.negate().div(r)),()=>T.assign(sample(state.T,uv)));return {T,E:sample(state.sky,vec2(mu.mul(.5).add(.5),sqrt(h.div(p.atmosphereHeight))))};}
export const getSplitScalarIlluminance=(point,light)=>Fn(()=>{const s=signals(point,light);return splitStruct(s.T.mul(state.color).mul(state.lux),s.E.mul(2*Math.PI).mul(state.color).mul(state.lux));})();
export const getSplitIlluminance=(point,normal,light)=>Fn(()=>{const s=signals(point,light);return splitStruct(s.T.mul(normal.dot(light).max(0)).mul(state.color).mul(state.lux),s.E.mul(normal.dot(point.normalize()).add(1).mul(.5)).mul(state.color).mul(state.lux));})();
