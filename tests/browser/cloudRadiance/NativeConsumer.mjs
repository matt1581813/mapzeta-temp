import {createShaderSource} from '../../../src/render/gpu/shaders/ShaderSource.ts';
import {createCloudShaderSource,cloudRadianceNumericCode} from '../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import planetField from './planetField.wgsl';
/** Test-only actual Backend consumer of product kernels; owns no encoder/submit. */
export class NativeConsumer{
 constructor(b){this.b=b;this.groups=[];}
 static async prepare(b,resources,code,entryPoint,field='world',signal){const owner=new NativeConsumer(b);const check=()=>{if(signal?.aborted)throw signal.reason;};try{
  check();const source=field==='world'?await createCloudShaderSource(code,entryPoint):await createShaderSource({id:'test/cloudRadiance/planet/'+entryPoint,stage:'compute',code:cloudRadianceNumericCode+'\n'+planetField+'\n'+code,entryPoints:[entryPoint]});check();owner.module=await b.shaderCompiler.acquireModule({source});check();
  const empty=await b.bindGroupLayouts.getOrCreate({entries:[]}),numbers=await b.bindGroupLayouts.getOrCreate({entries:[384,512,144].map((minBindingSize,binding)=>({binding,visibility:4,buffer:{type:'uniform',minBindingSize}}))}),images=await b.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,sampler:{type:'filtering'}},{binding:1,visibility:4,sampler:{type:'non-filtering'}},...[2,3,4,5,6,7,8,9,10].map(binding=>({binding,visibility:4,texture:{sampleType:binding>=7?'unfilterable-float':'float',viewDimension:[4,5,6,10].includes(binding)?'3d':'2d'}}))]}),frame=await b.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,buffer:{type:'uniform',minBindingSize:144}},{binding:1,visibility:4,buffer:{type:'uniform',minBindingSize:640}},{binding:2,visibility:4,buffer:{type:'read-only-storage'}},{binding:3,visibility:4,buffer:{type:'storage'}}]});check();
  const layout=await b.pipelineLayouts.getOrCreate([empty,numbers,images,frame]);owner.empty=await b.createBindGroup({layout:empty.layout,entries:[]});check();owner.pipeline=await b.pipelineCompiler.acquireCompute({layout,compute:{module:owner.module,entryPoint}});check();
  const current=resources.atmosphere.current;if(!current)throw new Error('Unpublished physical inputs.');
  owner.groups.push(await b.bindGroups.getOrCreate({layout:numbers,bindings:[resources.cloud,current.uniform,resources.radiance].map((buffer,binding)=>({binding,resource:b.resources.get(buffer)}))}));check();
  const material=[...resources.textures.samplers,...resources.textures.views,current.transmittance,current.multipleScattering,current.skyIrradiance,resources.bsm];owner.groups.push(await b.bindGroups.getOrCreate({layout:images,bindings:material.map((value,binding)=>({binding,resource:b.resources.get(value)}))}));check();
  owner.groups.push(await b.bindGroups.getOrCreate({layout:frame,bindings:[resources.coordinates,resources.shadow,resources.query,resources.output].map((buffer,binding)=>({binding,resource:b.resources.get(buffer)}))}));check();return owner;
 }catch(error){owner.destroy();throw error;}}
 encode(encoder,count){const pass=encoder.beginComputePass();try{pass.setPipeline(this.pipeline.pipeline);pass.setBindGroup(0,this.empty);for(let i=0;i<3;i++)pass.setBindGroup(i+1,this.groups[i].bindGroup);pass.dispatchWorkgroups(count);}finally{pass.end();}}
 destroy(){for(const group of this.groups){this.b.bindGroups.release(group);if(this.b.bindGroups.getReferenceCount(group.key)===0)this.b.bindGroups.invalidate(group.key);}this.groups.length=0;if(this.pipeline)this.b.pipelineCompiler.release(this.pipeline);if(this.module)this.b.shaderCompiler.release(this.module);}
}
