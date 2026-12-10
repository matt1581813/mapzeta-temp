import {createShaderSource} from '../../../src/render/gpu/shaders/ShaderSource.ts';
import {cloudRadianceCode} from '../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import intersections from '../../../src/render/features/volume/clouds/shaders/cloudRayIntersections.wgsl';
import geometry from '../../../src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl';
import depth from '../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import entry from 'cloud-frozen-view-wgsl';
const query=`@group(0) @binding(0) var<storage,read_write> probe:array<vec4f>;
@compute @workgroup_size(1) fn cloudObserverProbe(){probe[0]=atmosphere.observer;}
@compute @workgroup_size(8,8) fn cloudRayProbe(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=u32(cloudView.viewport.x)||id.y>=u32(cloudView.viewport.y)){return;}
 let pixel=vec2f(id.xy)+.5;let index=(id.y*u32(cloudView.viewport.x)+id.x)*9u;for(var i=0u;i<9u;i++){probe[index+i]=vec4f(0);}
 if(id.x==0u&&id.y==0u){let a=vec2f(35778000,.125);let b=vec2f(35778000,.25);let d=cloudPairAdd(b,-a);probe[u32(cloudView.viewport.x*cloudView.viewport.y)*9u]=vec4f(d.x+d.y,select(0.0,1.0,a.x+a.y==b.x+b.y),select(0.0,1.0,cloudScenePairLess(a,b)),select(0.0,1.0,cloudScenePairLess(vec2f(35778000,0),b)));}
 let ray=cloudSceneRay(pixel);probe[index]=vec4f(ray.entry,ray.length,ray.texels);probe[index+2u].w=textureLoad(cloudSceneDepth,vec2i(id.xy),0);probe[index+5u].w=textureLoad(cloudOpaqueCoverage,vec2i(id.xy),0).a;
 probe[index+6u]=vec4f(ray.origin.high,ray.interval.x);probe[index+7u]=vec4f(ray.origin.low,ray.interval.y);probe[index+8u]=vec4f(ray.direction,-1);
 if(cloudScenePairLess(ray.entry,vec2f(0))||ray.length<=0.0){return;}
 let start=cloudScenePositionAlong(ray.origin,ray.direction,ray.entry);let jitter=cloudGetSTBN(vec2i(id.xy),0);
 let absoluteResult=cloudMarchRadiance(start,ray.direction,ray.interval,jitter,ray.texels,pixel);
 let localResult=cloudMarchRadiance(start,ray.direction,vec2f(0,ray.length),jitter,ray.texels,pixel);
 probe[index+1u]=vec4f(f32(absoluteResult.samples),f32(localResult.samples),absoluteResult.opacity,localResult.opacity);
 probe[index+2u].xyz=vec3f(localResult.frontDistance,localResult.transmittance,cloudMappedPoint(start).height);
 probe[index+3u]=vec4f(localResult.luminance,localResult.opacity);
 if(localResult.opacity>0.0){let pair=cloudPairAdd(ray.entry,vec2f(localResult.frontDistance,0));probe[index+8u].w=pair.x+pair.y;let R=cloudParameters.rows[18].w;let air=cloudAirToPoint(AtmosphereRay(ray.point.normal*((R+ray.point.height)*.001),ray.direction,ray.point.height*.001),(pair.x+pair.y)*.001,vec2f(-1));probe[index+4u]=vec4f(air.transmittance,cloudView.photometry.x);probe[index+5u].xyz=air.luminance;}
}`;
/** Independent test entry calls actual product geometry/integration functions
 * with the production View's real native buffers and opaque attachments.
 */
export class RayProbe {
 static async create(b,scene,view){const owner=new RayProbe(b);try{await owner.prepare(scene,view);return owner;}catch(error){owner.destroy();throw error;}}
 constructor(b){this.b=b;this.groups=[];}
 async prepare(scene,view){
  const b=this.b,r=scene._resources;this.count=view.width*view.height;this.byteLength=this.count*144+16;this.buffer=b.createBufferResource({label:'Cloud temporal frozen product ray probe',size:this.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  const source=await createShaderSource({id:'test/cloudPass/actual-ray',stage:'compute',code:[cloudRadianceCode,intersections,geometry,depth,entry,query].join('\n'),entryPoints:['cloudRayProbe','cloudObserverProbe']});this.module=await b.shaderCompiler.acquireModule({source});
  const output=await b.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,buffer:{type:'storage'}}]}),entries=[{binding:0,visibility:4,sampler:{type:'filtering'}},{binding:1,visibility:4,sampler:{type:'non-filtering'}}];
  for(let binding=2;binding<=12;binding++)entries.push({binding,visibility:4,texture:{sampleType:binding>=7?'unfilterable-float':'float',viewDimension:[4,5,6,10].includes(binding)?'3d':'2d'}});entries.push({binding:13,visibility:4,texture:{sampleType:'depth',viewDimension:'2d'}});
  const images=await b.bindGroupLayouts.getOrCreate({entries}),frame=await b.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,buffer:{type:'uniform',minBindingSize:144}},{binding:1,visibility:4,buffer:{type:'uniform',minBindingSize:640}},{binding:2,visibility:4,buffer:{type:'uniform',minBindingSize:160}}]}),layout=await b.pipelineLayouts.getOrCreate([output,r.numbersLayout,images,frame]);
  this.pipeline=await b.pipelineCompiler.acquireCompute({layout,compute:{module:this.module,entryPoint:'cloudRayProbe'}});
  this.observerPipeline=await b.pipelineCompiler.acquireCompute({layout,compute:{module:this.module,entryPoint:'cloudObserverProbe'}});
  this.groups.push(await b.bindGroups.getOrCreate({layout:output,bindings:[{binding:0,resource:b.resources.get(this.buffer)}]}));
  for(const [index,groupLayout] of [[0,images],[1,frame]])this.groups.push(await b.bindGroups.getOrCreate({layout:groupLayout,bindings:view._groups[index].bindings.map(({binding,resource})=>({binding,resource}))}));
  this.numbers=r.normalNumbers;this.width=view.width;this.height=view.height;
 }
 encode(encoder){const pass=encoder.beginComputePass({label:'Cloud temporal frozen-ray diagnostic'});try{pass.setPipeline(this.pipeline.pipeline);pass.setBindGroup(0,this.groups[0].bindGroup);pass.setBindGroup(1,this.numbers.bindGroup);pass.setBindGroup(2,this.groups[1].bindGroup);pass.setBindGroup(3,this.groups[2].bindGroup);pass.dispatchWorkgroups(Math.ceil(this.width/8),Math.ceil(this.height/8));}finally{pass.end();}}
 encodeObserver(encoder){const pass=encoder.beginComputePass({label:'C2 observer identity diagnostic'});try{pass.setPipeline(this.observerPipeline.pipeline);pass.setBindGroup(0,this.groups[0].bindGroup);pass.setBindGroup(1,this.numbers.bindGroup);pass.setBindGroup(2,this.groups[1].bindGroup);pass.setBindGroup(3,this.groups[2].bindGroup);pass.dispatchWorkgroups(1);}finally{pass.end();}}
 destroy(){for(const group of this.groups){this.b.bindGroups.release(group);if(this.b.bindGroups.getReferenceCount(group.key)===0)this.b.bindGroups.invalidate(group.key);}this.groups.length=0;if(this.pipeline)this.b.pipelineCompiler.release(this.pipeline);if(this.observerPipeline)this.b.pipelineCompiler.release(this.observerPipeline);if(this.module)this.b.shaderCompiler.release(this.module);if(this.buffer&&!this.b.destroyed)this.b.releaseBufferResource(this.buffer);this.pipeline=this.observerPipeline=this.module=this.buffer=undefined;}
}
