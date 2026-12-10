import {SceneColorTarget} from '../../../src/render/gpu/SceneColorTarget.ts';
import {CloudViewPass as FrozenCloudViewPass} from 'cloud-frozen-view-pass';

const composition=`@group(0) @binding(0) var layer:texture_2d<f32>;
@group(0) @binding(1) var background:texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];return vec4f(p,0,1);}
@fragment fn fragment(@builtin(position) p:vec4f)->@location(0) vec4f {let c=textureLoad(layer,vec2i(p.xy),0);let b=textureLoad(background,vec2i(p.xy),0);return vec4f(c.rgb+b.rgb*(1.0-c.a),c.a+b.a*(1.0-c.a));}`;

/** Caller-owned full-resolution numerical targets and a test-only recomposition pass.
 * FrozenCloudViewPass is built from the immutable pre-edit source and original WGSL.
 */
export class LayerCapture {
 /** Prepare real layer/reference/recomposition consumers against the same Scene inputs.
  * @param {object} b Actual WebGPUBackend owning the current Scene transaction.
  * @param {object} scene Actual CloudScenePass with prepared density/BSM/air.
  * @param {object} surface Real geometric opaque input owner with width,height,source,coverage,depth.
  * @param {number} scale Prepared color multiplier,identical for all three consumers.
  * @returns {Promise<LayerCapture>} Caller-owned capture targets and borrowed View tokens.
  * @throws {Error} Native preparation failure; established owners are retired.
  */
 static async create(b,scene,surface,scale){const owner=new LayerCapture(b,scene,surface);try{await owner._prepare(scale);return owner;}catch(error){owner.destroy();throw error;}}
 /** @param {object} b Actual backend. @param {object} scene Actual cloud owner. @param {object} surface Actual opaque inputs. */
 constructor(b,scene,surface){this.b=b;this.scene=scene;this.surface=surface;this.targets=[];}
 /** @private Create FP32 outputs once before encoding.
  * @param {number} scale Current original photometric multiplier.
  * @returns {Promise<void>} Publishes native target/readback owners.
  * @throws {Error} Actual native or frozen-reference preparation error.
  */
 async _prepare(scale){
  const b=this.b,s=this.surface;for(let i=0;i<3;i++){const target=new SceneColorTarget(b);this.targets.push(target);target.publish(target.prepare({width:s.width,height:s.height,format:'rgba32float'}));}this.reference=this.targets[0].snapshot;this.color=this.targets[1].snapshot;this.composed=this.targets[2].snapshot;
  this.front=b.createTextureResource({label:'Cloud temporal caller-owned representative front',size:[s.width,s.height],format:'r32float',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC});this.frontView=b.createTextureView(this.front);
  this.referenceView=await FrozenCloudViewPass.create(this.scene._resources,s,this.scene.preparedShadowResources.view,()=>b.frameActive);this.referenceView.setPreparedColorScale(scale);
  this.layerView=await this.scene.prepareView({...s,output:'layer'});this.layerView.setPreparedColorScale(scale);
  const module=b.createShaderModule({label:'Cloud temporal test-only exact recomposition',code:composition});this.pipeline=await b.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format:'rgba32float'}]},primitive:{topology:'triangle-list'}});this.group=await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:this.color.view},{binding:1,resource:s.source.view}]});
  this.descriptor={label:'Cloud temporal test-only recomposition',colorAttachments:[{view:this.composed.view,loadOp:'clear',storeOp:'store'}]};this.stride=Math.ceil(s.width*16/256)*256;this.plane=this.stride*s.height;this.frontStride=Math.ceil(s.width*4/256)*256;
  this.reader=b.device.createBuffer({label:'Cloud temporal bounded result readback',size:this.plane*3+this.frontStride*s.height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 }
 /** Encode both the independent frozen original and the real production layer,then recompose on the original encoder.
  * @param {GPUCommandEncoder} encoder Actual existing Backend encoder.
  * @param {object} view Actual Camera FrameView.
  * @returns {void} No submission or readback is introduced.
  */
 encode(encoder,view){this.referenceView.encode(encoder,this.reference.view,view);this.scene.encode(encoder,this.layerView,this.color.view,this.frontView);const pass=encoder.beginRenderPass(this.descriptor);try{pass.setPipeline(this.pipeline);pass.setBindGroup(0,this.group);pass.draw(3);}finally{pass.end();}}
 /** Capture only the current finite case on its original encoder.
  * @param {GPUCommandEncoder} encoder Actual current encoder.
  * @returns {void} Appends copy commands only;mapping follows accepted submission.
  */
 capture(encoder){const s=this.surface;let index=0;for(const texture of [this.reference.texture,this.color.texture,this.composed.texture]){encoder.copyTextureToBuffer({texture},{buffer:this.reader,offset:this.plane*index++,bytesPerRow:this.stride},{width:s.width,height:s.height});}encoder.copyTextureToBuffer({texture:this.front},{buffer:this.reader,offset:this.plane*3,bytesPerRow:this.frontStride},{width:s.width,height:s.height});}
 /** Read the real FP32 color/front bytes after the finite case frame.
  * @returns {Promise<{reference:number[],layer:number[],composed:number[],front:number[]}>} Detached original/candidate outputs.
  * @throws {Error} Native readback failure.
  */
 async read(){await this.reader.mapAsync(GPUMapMode.READ);try{const mapped=this.reader.getMappedRange(),planes=[];for(let plane=0;plane<3;plane++){const values=[];for(let y=0;y<this.surface.height;y++)values.push(...new Float32Array(mapped,this.plane*plane+y*this.stride,this.surface.width*4));planes.push(values);}const front=[];for(let y=0;y<this.surface.height;y++)front.push(...new Float32Array(mapped,this.plane*3+y*this.frontStride,this.surface.width));return {reference:planes[0],layer:planes[1],composed:planes[2],front};}finally{this.reader.unmap();}}
 /** Update each retained real consumer between frames.
  * @param {number} scale New admitted prepared multiplier.
  * @returns {void} No new native owners.
  */
 setScale(scale){this.referenceView.setPreparedColorScale(scale);this.layerView.setPreparedColorScale(scale);}
 /** Retire input readers before their caller-owned source/depth textures;keep output owners alive for ownership proof.
  * @returns {void} Native View loans and input binding references are dropped.
  */
 releaseViews(){if(this.referenceView)this.referenceView.destroy();this.referenceView=undefined;if(this.layerView)this.scene.releaseView(this.layerView);this.layerView=undefined;this.group=undefined;}
 /** Release test readers before all caller-owned result targets.
  * @returns {void} Idempotently retires established owners,including partial preparation.
  */
 destroy(){this.releaseViews();this.reader?.destroy();this.reader=undefined;for(const target of this.targets)target.destroy();this.targets.length=0;if(this.front&&!this.b.destroyed)this.b.releaseTextureResource(this.front);this.front=this.frontView=undefined;this.pipeline=undefined;}
}
