import {createShaderSource} from '../../../src/render/gpu/shaders/ShaderSource.ts';
import {cloudRadianceCode} from '../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import {cloudShadowProducerPacker} from '../../../src/render/features/volume/clouds/CloudShadowCoordinates.ts';
import intersections from '../../../src/render/features/volume/clouds/shaders/cloudRayIntersections.wgsl';
import geometry from '../../../src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl';
import producer from '../../../src/render/features/volume/clouds/shaders/cloudShadowCompute.wgsl';
const query=`@group(0) @binding(0) var<storage,read_write> geometryResult:array<vec4f>;
@compute @workgroup_size(1) fn cloudShadowGeometryProbe(@builtin(global_invocation_id) id:vec3u){
 let cascade=id.x/3u;let sample=id.x%3u;let sourceIndex=select(1u,0u,atmosphere.sunDirectionLux.w>0.0);let index=sourceIndex*4u+cascade;
 let resolution=cloudShadowProducer.dispatch.x;let q=array<f32,3>(0,floor(resolution*.5),resolution-1.0);let pixel=vec2f(q[sample],q[2u-sample]);let xy=(pixel+.5)/resolution*2.0-1.0;
 let plane=cloudShadowTexelPlane(index,xy);let direction=-select(atmosphere.sunDirectionLux.xyz,atmosphere.moonDirectionLux.xyz,sourceIndex==1u);let root=cloudSceneSphere(plane,direction,cloudParameters.rows[18].z);let offset=id.x*4u;
 geometryResult[offset]=vec4f(plane.high,root.near.x);geometryResult[offset+1u]=vec4f(plane.low,root.near.y);geometryResult[offset+2u]=vec4f(0);geometryResult[offset+3u]=vec4f(0);
 if(root.valid&&root.near.x>=0.0){let start=cloudScenePositionAlong(plane,direction,root.near);geometryResult[offset+2u]=vec4f(start.high,cloudMappedPoint(start).height);geometryResult[offset+3u]=vec4f(start.low,1);}
}`;
/** Reads the real producer's paired texel inputs;the candidate BSM is still
 * generated exclusively by CloudShadowPass,never uploaded by this probe.
 */
export class ShadowProbe {
 static async create(b,scene){const owner=new ShadowProbe(b,scene);try{await owner.prepare();return owner;}catch(error){owner.destroy();throw error;}}
 constructor(b,scene){this.b=b;this.scene=scene;this.groups=[];this.byteLength=scene.shadowCoordinates.configuration.cascadeCount*3*64;}
 async prepare(){const b=this.b,r=this.scene._resources,source=await createShaderSource({id:'test/cloudPass/shadow-geometry',stage:'compute',code:[cloudRadianceCode,intersections,geometry,producer,query].join('\n'),entryPoints:['cloudShadowGeometryProbe']});this.module=await b.shaderCompiler.acquireModule({source});
  const output=await b.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,buffer:{type:'storage'}}]}),empty=await b.bindGroupLayouts.getOrCreate({entries:[]}),frame=await b.bindGroupLayouts.getOrCreate({entries:[{binding:0,visibility:4,buffer:{type:'uniform',minBindingSize:144}},{binding:1,visibility:4,buffer:{type:'uniform',minBindingSize:640}},{binding:2,visibility:4,buffer:{type:'uniform',minBindingSize:cloudShadowProducerPacker.getLayout().blockSize}}]}),layout=await b.pipelineLayouts.getOrCreate([output,r.numbersLayout,empty,frame]);
  this.pipeline=await b.pipelineCompiler.acquireCompute({layout,compute:{module:this.module,entryPoint:'cloudShadowGeometryProbe'}});this.buffer=b.createBufferResource({label:'C2 actual BSM texel geometry',size:this.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});this.groups.push(await b.bindGroups.getOrCreate({layout:output,bindings:[{binding:0,resource:b.resources.get(this.buffer)}]}));this.groups.push(await b.bindGroups.getOrCreate({layout:frame,bindings:this.scene._shadowPass._groups[1].bindings.map(({binding,resource})=>({binding,resource}))}));this.empty=await b.createBindGroup({layout:empty.layout,entries:[]});this.numbers=r.shadowNumbers;
 }
 encode(encoder){const pass=encoder.beginComputePass({label:'C2 actual BSM texel geometry diagnostic'});try{pass.setPipeline(this.pipeline.pipeline);pass.setBindGroup(0,this.groups[0].bindGroup);pass.setBindGroup(1,this.numbers.bindGroup);pass.setBindGroup(2,this.empty);pass.setBindGroup(3,this.groups[1].bindGroup);pass.dispatchWorkgroups(this.scene.shadowCoordinates.configuration.cascadeCount*3);}finally{pass.end();}}
 expected(){const c=this.scene.shadowCoordinates,source=c.activeMask&1?0:1,result=[];for(let cascade=0;cascade<c.configuration.cascadeCount;cascade++)for(let sample=0;sample<3;sample++){const n=c.configuration.resolution,p=[0,Math.floor(n*.5),n-1],x=(p[sample]+.5)/n*2-1,y=(p[2-sample]+.5)/n*2-1,index=source*4+cascade,m=c.producer.inverseMatrices[index],center=c.nearPlaneCenters[index];result.push({source,cascade,pixel:[p[sample],p[2-sample]],plane:[center.x+m[0]*x+m[4]*y,center.y+m[1]*x+m[5]*y,center.z+m[2]*x+m[6]*y]});}return result;}
 destroy(){for(const group of this.groups){this.b.bindGroups.release(group);if(this.b.bindGroups.getReferenceCount(group.key)===0)this.b.bindGroups.invalidate(group.key);}this.groups.length=0;if(this.pipeline)this.b.pipelineCompiler.release(this.pipeline);if(this.module)this.b.shaderCompiler.release(this.module);if(this.buffer&&!this.b.destroyed)this.b.releaseBufferResource(this.buffer);this.pipeline=this.module=this.buffer=undefined;}
}
