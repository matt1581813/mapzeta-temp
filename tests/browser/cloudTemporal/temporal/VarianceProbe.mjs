import {varianceOracle} from './varianceOracle.mjs';
import depth from '../../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import resolve from '../../../../src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl';
import variance from '../../../../src/render/features/temporalReconstruction/clouds/shaders/cloudVarianceClip.wgsl';
import geometry from '../../../../src/render/features/volume/clouds/shaders/cloudGeometryMath.wgsl';
import {cloudTemporalUniforms} from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalParameters.ts';
import {UniformPacker} from '../../../../src/render/gpu/uniforms/UniformPacker.ts';

const controls=[
 [[.2,.3,.4,.1],[8,-2,4,.9],[.4,.2,.3,.2],[.1,.7,.2,.3],[.5,.4,.6,.5],[.2,.5,.3,.7]],
 [[1,1,1,0],[1,1,1,1],[1,1,1,.1],[1,1,1,.2],[1,1,1,.3],[1,1,1,.4]],
 [[0,0,0,0],[100,0,0,1],[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]],
 [[1,2,3,.4],[1,2,3,.4],[1,2,3,.4],[1,2,3,.4],[1,2,3,.4],[1,2,3,.4]],
 [[.2,.3,.4,0],[8,-2,4,.3],[.4,.2,.3,.1],[.1,.7,.2,.2],[.5,.4,.6,.3],[.2,.5,.3,.4]],
 [[1,1,1,.2],[1,1,1,0],[1,1,1,0],[1,1,1,.3],[1,1,1,.4],[1,1,1,.5]],
 [[1,1,1,.2],[1,1,1,.5],[1,1,1,0],[1,1,1,.3],[1,1,1,.4],[1,1,1,.5]],
 [[1,1,1,.2],[2,2,2,.3],[1,1,1,.2],[1,1,1,.2],[1,1,1,.2],[1,1,1,.2]],
 [[1,1,1,.4],[1,1,1,-1],[1,1,1,.4],[1,1,1,.4],[1,1,1,.4],[1,1,1,.4]],
 [[1,1,1,.4],[1,1,1,2],[1,1,1,.4],[1,1,1,.4],[1,1,1,.4],[1,1,1,.4]]
];
// Independent complete-ray Alpha moments: sum,square sum,count,padding.
const alphaMoments=[[1.8,.88,5,0],[1,.3,5,0],[0,0,5,0],[2,.8,5,0],[1,.3,5,0],[1.4,.54,5,0],[1.4,.54,5,0],[1,.2,5,0],[4.4,4.16,9,0],[4.4,4.16,9,0]];
const expectedAlpha=[.7908131846,.4828427125,0,.4,.3,0,.5,.2,0,1];

/** Same-device numerical probes call original-generated TSL and the actual production WGSL helpers. */
export class VarianceProbe {
 /** @param {object} b Existing Backend. @param {object} parameters Actual retained production values.
  * @returns {Promise<VarianceProbe>} Native bounded probe. @throws {Error} Preparation failure after cleanup.
  */
 static async create(b,parameters){const owner=new VarianceProbe(b);try{await owner._prepare(parameters);return owner;}catch(error){owner.destroy();throw error;}}
 /** @param {object} b Existing Backend with the only native device/queue. */
 constructor(b){this.b=b;this.textures=[];this.buffers=[];}
 /** @private Build actual original TSL code without creating a Three renderer/device. */
 async _prepare(parameters){
  const b=this.b;this.originalCode=varianceOracle();const kernel=`
@group(0) @binding(0) var<storage,read> queries:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> answers:array<vec4f>;
@compute @workgroup_size(1) fn probe(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let q=i*7u;let out=i*7u;
 answers[out]=frozenVariance(queries[q],queries[q+1u],queries[q+2u],queries[q+3u],queries[q+4u],queries[q+5u],2.0);
 answers[out+1u]=cloudClipByMoments(queries[q],queries[q+1u],queries[q+2u],queries[q+3u],queries[q+4u],queries[q+5u],2.0);
 let a=resolveHistoryBilinear(vec2f(.25,.25),0.0,vec4f(9));let b=resolveHistoryBilinear(vec2f(.5,.25),0.0,vec4f(9));let c=resolveHistoryBilinear(vec2f(.2501,.25),0.0,vec4f(9));
 answers[out+2u]=a.color;answers[out+3u]=b.color;answers[out+4u]=c.color;
 answers[out+5u]=vec4f(cloudClipByMoments(queries[q],queries[q+1u],queries[q+2u],queries[q+3u],queries[q+4u],queries[q+5u],2.0).rgb,cloudClipOpacity(queries[q+1u].a,queries[q+6u].xyz,2.0));
 answers[out+6u]=vec4f(select(0.0,1.0,a.valid),select(0.0,1.0,b.valid),select(0.0,1.0,c.valid),0.0);
}`;
  this.shader=[depth,geometry,variance,resolve,this.originalCode,kernel].join('\n');const module=b.createShaderModule({label:'Original variance and production bilinear controls',code:this.shader});this.pipeline=await b.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'probe'}});
  const queries=this._buffer(controls.length*7*16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);b.device.queue.writeBuffer(queries,0,new Float32Array(controls.flatMap((control,index)=>[...control,alphaMoments[index]]).flat()));this.answers=this._buffer(controls.length*7*16,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
  const packer=new UniformPacker(cloudTemporalUniforms),writer=packer.createPreparedWriter(parameters.values),uniform=this._buffer(packer.getLayout().blockSize,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  // Set extent through the packer's stable named values, avoiding any hard-coded ABI offsets.
  const saved=Array.from(parameters.values.extentPhase);parameters.values.extentPhase[0]=2;parameters.values.extentPhase[1]=2;writer.write();b.device.queue.writeBuffer(uniform,0,writer.bytes);parameters.values.extentPhase.set(saved);
  const color=this._texture('rgba32float'),front=this._texture('r32float'),complete=this._texture('r8unorm');b.device.queue.writeTexture({texture:color},new Float32Array([1,2,3,.4,0,0,0,0,0,0,0,0,0,0,0,0]),{bytesPerRow:32},[2,2]);b.device.queue.writeTexture({texture:front},new Float32Array([0,-1,-1,-1]),{bytesPerRow:8},[2,2]);b.device.queue.writeTexture({texture:complete},new Uint8Array([255,0,0,0]),{bytesPerRow:2},[2,2]);
  this.groups=[await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:queries}},{binding:1,resource:{buffer:this.answers}}]}),await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(1),entries:[{binding:0,resource:{buffer:uniform}}]}),await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(2),entries:[{binding:2,resource:b.createTextureView(color)},{binding:3,resource:b.createTextureView(front)},{binding:6,resource:b.createTextureView(complete)}]})];
  this.reader=b.device.createBuffer({size:controls.length*7*16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 }
 /** @private Record native buffer parent immediately. */
 _buffer(size,usage){const buffer=this.b.createBufferResource({size,usage});this.buffers.push(buffer);return buffer;}
 /** @private Test-only 2x2 texture with one valid centre and empty neighbours. */
 _texture(format){const texture=this.b.createTextureResource({size:[2,2],format,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});this.textures.push(texture);return texture;}
 /** @param {GPUCommandEncoder} encoder Existing frame encoder. @returns {void} Finite compute and copy only. */
 encode(encoder){const pass=encoder.beginComputePass();try{pass.setPipeline(this.pipeline);for(let i=0;i<3;i++)pass.setBindGroup(i,this.groups[i]);pass.dispatchWorkgroups(controls.length);}finally{pass.end();}encoder.copyBufferToBuffer(this.answers,0,this.reader,0,controls.length*7*16);}
 /** @returns {Promise<object>} Actual original/candidate comparisons and zero-weight controls. @throws {Error} Numeric mismatch. */
 async read(){await this.reader.mapAsync(GPUMapMode.READ);try{const values=Array.from(new Float32Array(this.reader.getMappedRange()));let maximum=0;const policy=[];for(let i=0;i<controls.length;i++){
  const actual=values.slice(i*28+20,i*28+24),expected=[...values.slice(i*28+4,i*28+7),expectedAlpha[i]];
  for(let c=0;c<4;c++){const original=values[i*28+c],candidate=values[i*28+4+c];maximum=Math.max(maximum,Math.abs(original-candidate));if(!Number.isFinite(candidate)||Math.abs(original-candidate)>1e-5+1e-4*Math.abs(original))throw new Error('Original variance mismatch');if(Math.abs(values[i*28+8+c]-[1,2,3,.4][c])>1e-6||values[i*28+12+c]!==9||values[i*28+16+c]!==9)throw new Error('Zero/nonzero history tap control failed');if(!Number.isFinite(actual[c])||!Number.isFinite(expected[c])||Math.abs(actual[c]-expected[c])>1e-5+1e-4*Math.abs(expected[c]))throw new Error('Independent Alpha moments failed at control '+i);}
  if(values[i*28+24]!==1||values[i*28+25]!==0||values[i*28+26]!==0)throw new Error('Explicit bilinear history validity mismatch');
  const composite=[];for(const background of [0,.25,2]){const output=actual.slice(0,3).map(value=>value+background*(1-actual[3])),reference=expected.slice(0,3).map(value=>value+background*(1-expected[3]));for(let c=0;c<3;c++)if(Math.abs(output[c]-reference[c])>1e-5+1e-4*Math.abs(reference[c]))throw new Error('Integrated radiance composition mismatch');composite.push({background,output,reference});}
  policy.push({index:i,alphaMoments:alphaMoments[i].slice(0,3),actual,expected,composite,compositionScope:'CPU derivation from GPU policy outputs; not a GPU composition draw'});
 }if(values[28+3]!==1||policy[1].actual[3]>=1)throw new Error('Same-RGB different-Alpha bounded control was not reached');return {maximum,values,policy,originalGeneratedCode:this.originalCode};}finally{this.reader.unmap();}}
 /** @returns {void} Retire native probe resources through their existing owner. */
 destroy(){this.reader?.destroy();if(!this.b.destroyed){for(const buffer of this.buffers)this.b.releaseBufferResource(buffer);for(const texture of this.textures)this.b.releaseTextureResource(texture);}this.buffers.length=0;this.textures.length=0;}
}
