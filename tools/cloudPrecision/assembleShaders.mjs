import {readFile} from 'node:fs/promises';

/** Extract one complete original WGSL function, preserving its body bytes.
 * @param {string} code Frozen source. @param {string} name Exact function name.
 * @returns {string} Verbatim function text. @throws {Error} Missing fixed source function.
 */
export function extractFunction(code,name){const start=code.indexOf('fn '+name+'(');if(start<0)throw new Error('Missing frozen function '+name);const open=code.indexOf('{',start);let depth=1,end=open+1;for(;depth;end++){if(code[end]==='{')depth++;if(code[end]==='}')depth--;}return code.slice(start,end);}
/** Assemble preparation-only single-factor variants from frozen production functions and explicit candidate files.
 * @param {object} source Frozen geometry/world/surface text. @returns {Promise<object[]>} Five actual WGSL programs, never product patches.
 */
export async function assembleShaders(source){
 const product=await readFile('tests/fixtures/cloudPrecision/splitProduct.wgsl','utf8'),root=await readFile('tests/fixtures/cloudPrecision/splitRoot.wgsl','utf8'),remainder=await readFile('tests/fixtures/cloudPrecision/splitRemainder.wgsl','utf8'),surface=await readFile('tests/fixtures/cloudPrecision/splitSurface.wgsl','utf8'),baseRemainder=extractFunction(source.world,'cloudPositionPlaneRemainder'),baseSurfaceAdd=extractFunction(source.surface,'cloudSurfacePairAdd'),baseSurfaceMultiply=extractFunction(source.surface,'cloudSurfacePairMultiply'),variants=[];
 for(const name of ['baseline','multiply','root','remainder','surface']){
  let core=source.geometry;if(name!=='baseline')core=core.replace(extractFunction(core,'cloudPairMultiply'),product);if(name==='root'||name==='remainder'||name==='surface')core=core.replace(extractFunction(core,'cloudSceneSphereAtRadius'),root);
  const sphere=extractFunction(core,'cloudSceneSphereAtRadius'),rootBlock=sphere.slice(sphere.indexOf('let root=sqrt(D);'),sphere.indexOf('let signB=')),rootProbe='fn cloudPrecisionRootProbe(discriminant:vec2f)->vec2f {let D=discriminant.x+discriminant.y;'+rootBlock+'return vec2f(root,rootLow);}',code=[core,name==='remainder'||name==='surface'?remainder:baseRemainder,baseSurfaceAdd,name==='surface'?surface:baseSurfaceMultiply,rootProbe,kernel].join('\n');
  variants.push({name,entryPoint:'precisionMain',code:extractFunction(source.beer,'cloudStructureNormal')+'\n'+code,factors:{pairMultiply:name!=='baseline',sqrtResidual:['root','remainder','surface'].includes(name),periodResidual:['remainder','surface'].includes(name),surfaceMultiply:name==='surface'}});
 }return variants;
}
const kernel=`struct PrecisionQuery {meta:vec4f,a:vec4f,aLow:vec4f,b:vec4f,bLow:vec4f,controls:vec4f,normal:vec4f,pad:vec4f}
@group(0) @binding(0) var<storage,read> precisionQueries:array<PrecisionQuery>;
@group(0) @binding(1) var<storage,read_write> precisionResults:array<vec4f>;
@group(0) @binding(2) var<uniform> precisionDispatch:vec4u;
@compute @workgroup_size(64) fn precisionMain(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=precisionDispatch.x){return;}
 let q=precisionQueries[id.x];let out=id.x*4u;let kind=u32(q.meta.x);let tag=f32(precisionDispatch.y+1u);
 precisionResults[out]=vec4f(0);precisionResults[out+1u]=vec4f(0,0,0,tag);
 precisionResults[out+2u]=vec4f(0);precisionResults[out+3u]=vec4f(0);
 if(kind==1u){let value=cloudPairMultiply(q.a.xy,q.b.xy);precisionResults[out]=vec4f(value,0,0);}
 else if(kind==5u){let value=cloudSurfacePairMultiply(q.a.xy,q.b.xy);precisionResults[out]=vec4f(value,0,0);}
 else if(kind==2u){let base=cloudPositionFromEcefWithMapping(q.a.xyz,q.aLow.xyz,q.b.xyz,q.bLow.xyz);let p=cloudScenePosition(base.high,base.low,q.normal.xyz*(q.b.xyz+q.bLow.xyz));precisionResults[out]=vec4f(p.high,0);precisionResults[out+1u]=vec4f(p.low,tag);}
 else if(kind==3u){let p=CloudPosition(q.a.xyz,q.aLow.xyz);let roots=cloudSceneSphereAtRadius(p,q.b.xyz,q.controls.z,q.controls.xy);precisionResults[out]=vec4f(roots.near,roots.far);precisionResults[out+1u]=vec4f(select(0.0,1.0,roots.valid),cloudPositionHeight(p,q.controls.xy),0,tag);}
 else if(kind==4u){let p=CloudPosition(q.a.xyz,q.aLow.xyz);let value=cloudPositionPlaneRemainder(p,q.normal.xyz,q.controls.w);let dotPair=cloudPositionDot(p,q.normal.xyz);precisionResults[out]=vec4f(value,dotPair,0);}
 else if(kind==7u){let value=cloudPrecisionRootProbe(q.a.xy);precisionResults[out]=vec4f(value,value.y*(2.0*value.x),value.x+value.y);}
 else if(kind==8u){let p=CloudPosition(q.a.xyz,q.aLow.xyz);let top=cloudSceneSphereAtRadius(p,q.b.xyz,q.controls.w,q.controls.xy);if(top.valid&&top.near.x>=0.0){let bottom=cloudSceneSphereAtRadius(p,q.b.xyz,q.controls.z,q.controls.xy);var end=top.far;if(bottom.valid&&bottom.near.x>=0.0){end=bottom.near;}let difference=cloudPairAdd(end,-top.near);let length=max(0.0,difference.x+difference.y);let origin=cloudScenePositionAlong(p,q.b.xyz,top.near);let period=clamp(length/q.normal.y,q.normal.z,q.normal.w);let normal=cloudStructureNormal(q.b.xyz,q.normal.x);precisionResults[out]=vec4f(cloudPositionPlaneRemainder(origin,normal,period),period,length,1);precisionResults[out+1u]=vec4f(normal,tag);precisionResults[out+2u]=vec4f(origin.high,0);precisionResults[out+3u]=vec4f(origin.low,0);}}
}`;
