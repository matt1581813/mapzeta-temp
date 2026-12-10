import {createShaderSource} from '../../../src/render/gpu/shaders/ShaderSource.ts';
import {cloudAtmosphereSamplingCode} from '../../../src/render/features/volume/clouds/CloudAtmosphereInputs.ts';
import entry from './airEntry.wgsl';
/** Test-only native consumer of actual product air/sky numerical functions. */
export class QueryKernel{
 constructor(backend){this.b=backend;this.groups=[];}
 static async prepare(backend,inputs,input,output){const q=new QueryKernel(backend);try{
  const source=await createShaderSource({id:'test/cloudScene/air',stage:'compute',code:cloudAtmosphereSamplingCode+'\n'+entry,entryPoints:['cloudAirQueryMain']});q.module=await backend.shaderCompiler.acquireModule({source});
  const empty=await backend.bindGroupLayouts.getOrCreate({entries:[]}),uniform=await backend.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,buffer:{type:'uniform',minBindingSize:512}}]}),images=await backend.bindGroupLayouts.getOrCreate({entries:[0,1,2].map(binding=>({binding,visibility:4,texture:{sampleType:'unfilterable-float',viewDimension:'2d'}}))}),queries=await backend.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,buffer:{type:'read-only-storage'}},{binding:1,visibility:4,buffer:{type:'storage'}}]});
  const layout=await backend.pipelineLayouts.getOrCreate([empty,uniform,images,queries]);q.empty=await backend.createBindGroup({layout:empty.layout,entries:[]});q.pipeline=await backend.pipelineCompiler.acquireCompute({layout,compute:{module:q.module,entryPoint:'cloudAirQueryMain'}});
  const current=inputs.current;if(!current)throw new Error('Query tried unpublished physical inputs.');
  q.groups.push(await backend.bindGroups.getOrCreate({layout:uniform,bindings:[{binding:0,resource:backend.resources.get(current.uniform)}]}));
  q.groups.push(await backend.bindGroups.getOrCreate({layout:images,bindings:[current.transmittance,current.multipleScattering,current.skyIrradiance].map((view,binding)=>({binding,resource:backend.resources.get(view)}))}));
  q.groups.push(await backend.bindGroups.getOrCreate({layout:queries,bindings:[{binding:0,resource:backend.resources.get(input)},{binding:1,resource:backend.resources.get(output)}]}));return q;
 }catch(error){q.destroy();throw error;}}
 encode(encoder,count){const pass=encoder.beginComputePass();try{pass.setPipeline(this.pipeline.pipeline);pass.setBindGroup(0,this.empty);for(let i=0;i<3;i++)pass.setBindGroup(i+1,this.groups[i].bindGroup);pass.dispatchWorkgroups(count);}finally{pass.end();}}
 destroy(){for(const group of this.groups){this.b.bindGroups.release(group);if(this.b.bindGroups.getReferenceCount(group.key)===0)this.b.bindGroups.invalidate(group.key);}this.groups.length=0;if(this.pipeline)this.b.pipelineCompiler.release(this.pipeline);if(this.module)this.b.shaderCompiler.release(this.module);}
}
