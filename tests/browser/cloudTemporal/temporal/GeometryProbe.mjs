import depth from '../../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import geometry from '../../../../src/render/features/volume/clouds/shaders/cloudGeometryMath.wgsl';
import variance from '../../../../src/render/features/temporalReconstruction/clouds/shaders/cloudVarianceClip.wgsl';
import resolve from '../../../../src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl';
import originalGeometry from 'cloud-frozen-geometry-wgsl';
import {UniformPacker} from '../../../../src/render/gpu/uniforms/UniformPacker.ts';
import {cloudTemporalUniforms} from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalParameters.ts';
import {assertGeometryCapture} from './fixtureAssertions.mjs';

/** Test-only same-Backend calls into the actual full-target geometry and immutable old comparison predicate. */
export class GeometryProbe {
 /** @param {object} b Actual Backend. @param {object} surface Same raster inputs. @param {object} temporal Production consumer.
  * @returns {Promise<GeometryProbe>} Bounded compute/readback owner. @throws {Error} Native preparation failure after cleanup.
  */
 static async create(b,surface,temporal){const owner=new GeometryProbe(b,surface,temporal);try{await owner._prepare();return owner;}catch(error){owner.destroy();throw error;}}
 /** @param {object} b Native owner. @param {object} surface Raster owner. @param {object} temporal Production consumer. */
 constructor(b,surface,temporal){Object.assign(this,{b,surface,temporal});this.buffers=[];}
 /** @private Generate only a renamed original function identifier; its arithmetic body stays verbatim. */
 async _prepare(){
  const b=this.b,h=this.temporal.history,packer=new UniformPacker(cloudTemporalUniforms);this.writer=packer.createPreparedWriter(this.temporal.parameters.values);this.uniform=this._buffer(packer.getLayout().blockSize,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);this.byteLength=h.width*h.height*64;this.output=this._buffer(this.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
  const predicate=originalGeometry.match(/fn cloudScenePairLess\([^\n]+/)[0].replace('fn cloudScenePairLess','fn frozenPairLess');
  const kernel=`@group(0) @binding(0) var<storage,read_write> result:array<vec4f>;
@compute @workgroup_size(8,8) fn geometryProbe(@builtin(global_invocation_id) id:vec3u){
 let size=vec2u(temporal.extentPhase.xy);if(any(id.xy>=size)){return;}
 let pixel=vec2i(id.xy);let ray=resolveRay(vec2f(pixel)+.5);let shell=resolveShell(ray);let targetSurface=resolveTarget(pixel);let low=pixel/4;let sampled=resolveFullPixel(low);let i=(id.y*size.x+id.x)*4u;
 result[i]=vec4f(targetSurface.limit,select(0.0,1.0,targetSurface.truncated),textureLoad(currentTruncatedLimit,low,0).r,textureLoad(currentFront,low,0).r);
 result[i+1u]=vec4f(shell.entry,shell.end);let end=shell.end;let before=bitcast<f32>(bitcast<u32>(end.x)-1u);let after=bitcast<f32>(bitcast<u32>(end.x)+1u);
 let a=cloudScenePairLess(vec2f(before,0),end);let b=cloudScenePairLess(vec2f(end.x,0),end);let c=cloudScenePairLess(vec2f(after,0),end);
 let independent=vec3f(select(0.0,1.0,frozenPairLess(vec2f(before,0),end)),select(0.0,1.0,frozenPairLess(vec2f(end.x,0),end)),select(0.0,1.0,frozenPairLess(vec2f(after,0),end)));
 let candidate=vec3f(select(0.0,1.0,a),select(0.0,1.0,b),select(0.0,1.0,c));result[i+2u]=vec4f(candidate,select(0.0,1.0,all(candidate==independent)));
 result[i+3u]=vec4f(ray.k,ray.directionEC.z,select(0.0,1.0,all(sampled==pixel)),0);
}`;
  this.code=[depth,geometry,variance,resolve,predicate,kernel].join('\n');const module=b.createShaderModule({label:'Cloud full-target/guide and exact boundary predicate',code:this.code});this.pipeline=await b.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'geometryProbe'}});
  this.groups=[await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.output}}]}),await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(1),entries:[{binding:0,resource:{buffer:this.uniform}}]}),await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(2),entries:[{binding:1,resource:h.current.front.view},{binding:4,resource:this.surface.coverage.view},{binding:5,resource:h.current.truncatedLimit.view},{binding:7,resource:this.surface.depth.view}]})];this.reader=b.device.createBuffer({size:this.byteLength,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 }
 /** @private Allocate and immediately track parent ownership. */
 _buffer(size,usage){const buffer=this.b.createBufferResource({size,usage});this.buffers.push(buffer);return buffer;}
 /** @param {GPUCommandEncoder} encoder Original finite capture encoder. @returns {void} Actual geometry/provenance readback commands. */
 encode(encoder){this.writer.write();this.b.device.queue.writeBuffer(this.uniform,0,this.writer.bytes);const pass=encoder.beginComputePass();try{pass.setPipeline(this.pipeline);for(let i=0;i<3;i++)pass.setBindGroup(i,this.groups[i]);pass.dispatchWorkgroups(Math.ceil(this.surface.width/8),Math.ceil(this.surface.height/8));}finally{pass.end();}encoder.copyBufferToBuffer(this.output,0,this.reader,0,this.byteLength);}
 /** @returns {Promise<object>} Actual per-pixel geometry and a central shell-plane eye distance. @throws {Error} Predicate/guide mismatch. */
 async read(){await this.reader.mapAsync(GPUMapMode.READ);try{return assertGeometryCapture(Array.from(new Float32Array(this.reader.getMappedRange())),this.surface.width,this.surface.height);}finally{this.reader.unmap();}}
 /** @returns {void} Retire probe parents after its finite capture window. */
 destroy(){this.reader?.destroy();if(!this.b.destroyed)for(const buffer of this.buffers)this.b.releaseBufferResource(buffer);this.buffers.length=0;}
}
