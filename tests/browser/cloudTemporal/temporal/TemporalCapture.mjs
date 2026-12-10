import {CloudViewPass as AcceptedView} from 'cloud-accepted-view';
import {CloudViewPass as OriginalView} from 'cloud-original-view';
import {SCENE_COLOR_SCALE} from '../../../../src/shared/color/SceneColorEncoding.ts';

const compose=`@group(0) @binding(0) var cloud:texture_2d<f32>;@group(0) @binding(1) var background:texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}
@fragment fn fragment(@builtin(position) p:vec4f)->@location(0) vec4f {let c=textureLoad(cloud,vec2i(p.xy),0);let b=textureLoad(background,vec2i(p.xy),0);return vec4f(c.rgb+b.rgb*(1.0-c.a),c.a+b.a*(1.0-c.a));}`;

/** Bounded true FP32 readback plus independent frozen full kernels at the same STBN slice. */
export class TemporalCapture {
 /** @param {object} b Actual Backend. @param {object} scene Actual cloud Scene. @param {object} surface Real full depth/coverage.
  * @param {object} temporal Actual production temporal consumer. @param {Uint8Array} stbn Immutable original STBN payload.
  * @returns {Promise<TemporalCapture>} Complete capture owner. @throws {Error} Native preparation failure with cleanup.
  */
 static async create(b,scene,surface,temporal,stbn){const owner=new TemporalCapture(b,scene,surface,temporal,stbn);try{await owner._prepare();return owner;}catch(error){owner.destroy();throw error;}}
 /** @param {object} b Native Backend. @param {object} scene Scene cloud owner. @param {object} surface Raster owner.
  * @param {object} temporal Production low/resolve owner. @param {Uint8Array} stbn Original payload bytes.
  */
 constructor(b,scene,surface,temporal,stbn){Object.assign(this,{b,scene,surface,temporal,stbn});this.parents=[];this.groups=[];}
 /** @private Allocate bounded numerical outputs and real independent frozen references. */
 async _prepare(){
  const b=this.b,s=this.surface,h=this.temporal.history;
  this.fullColor=this._target('frozen full layer','rgba32float');this.fullFront=this._target('frozen full front','r32float');this.original=this._target('frozen original composite','rgba32float');
  this.oracleSTBN=b.createTextureResource({label:'Test oracle selected STBN slice zero',size:[128,128,1],dimension:'3d',format:'r8unorm',usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING});this.parents.push(this.oracleSTBN);const oracleView=b.createTextureView(this.oracleSTBN,{dimension:'3d'});
  const real=this.scene._resources,resources={...real,textures:{...real.textures,views:[...real.textures.views.slice(0,4),oracleView]}};
  // Frozen kernel text is unchanged. Only its test-owned slice0 payload is the candidate's selected slice.
  this.accepted=await AcceptedView.create(resources,{...s,output:'layer'},this.scene.preparedShadowResources.view,()=>b.frameActive);this.accepted.setPreparedColorScale(SCENE_COLOR_SCALE);
  this.frozen=await OriginalView.create(resources,s,this.scene.preparedShadowResources.view,()=>b.frameActive);this.frozen.setPreparedColorScale(SCENE_COLOR_SCALE);
  const module=b.createShaderModule({label:'Temporal test exact recomposition',code:compose});this.pipeline=await b.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format:'rgba32float'}]},primitive:{topology:'triangle-list'}});
  for(const frame of h.frames)this.groups.push(await b.createBindGroup({layout:this.pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:frame.color.view},{binding:1,resource:s.source.view}]}));
  this.pass={label:'Cloud temporal test composition',colorAttachments:[{view:s.output.view,loadOp:'clear',storeOp:'store'}]};
  this.planes=[['lowColor',h.current.color,4],['lowFront',h.current.front,1],['resolvedColor',h.frames[0].color,4],['resolvedFront',h.frames[0].front,1],['fullColor',this.fullColor,4],['fullFront',this.fullFront,1],['original',this.original,4],['composed',s.output,4],['background',s.source,4],['coverage',s.coverage,4],['depth',s.depth,1],['lowTruncatedLimit',h.current.truncatedLimit,1],['resolvedComplete',h.frames[0].complete,1,1]].map(([name,target,channels,bytes=4])=>({name,target,channels,bytes,stride:Math.ceil(target.width*channels*bytes/256)*256}));
  let size=0;for(const plane of this.planes){plane.offset=size;size+=plane.stride*plane.target.height;}
  this.reader=b.device.createBuffer({label:'Temporal finite capture FP32',size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 }
 /** @private Prepare one same-extent test target and record parent ownership first. */
 _target(label,format){const s=this.surface,texture=this.b.createTextureResource({label,size:[s.width,s.height],format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC});this.parents.push(texture);return {texture,view:this.b.createTextureView(texture),width:s.width,height:s.height};}
 /** Prepare same-slice oracle bytes outside its finite capture encoder.
  * @returns {void} Writes only test-owned STBN slice0; production STBN is never copied or modified.
  */
 prepareSlice(){const offset=this.temporal.history.phase*128*128;this.b.device.queue.writeTexture({texture:this.oracleSTBN},this.stbn.subarray(offset,offset+128*128),{bytesPerRow:128,rowsPerImage:128},[128,128,1]);}
 /** Compose the true resolved signal into the caller's existing output.
  * @param {GPUCommandEncoder} encoder Existing frame encoder. @returns {void} A real test-only composition draw.
  */
 compose(encoder){const pass=encoder.beginRenderPass(this.pass);try{pass.setPipeline(this.pipeline);pass.setBindGroup(0,this.groups[this.temporal.history.writeIndex]);pass.draw(3);}finally{pass.end();}}
 /** Encode both frozen full kernels and bounded copies after the actual low -> resolve.
  * @param {GPUCommandEncoder} encoder Original encoder. @param {object} view Actual raster Camera loan.
  * @returns {void} Readback commands only; no submit or completion wait.
  */
 capture(encoder,view){
  this.accepted.encode(encoder,this.fullColor.view,view,this.fullFront.view);this.frozen.encode(encoder,this.original.view,view);
  const output=this.temporal.output;this.planes[2].target=output.color;this.planes[3].target=output.front;this.planes[12].target=output.complete;
  for(const plane of this.planes)encoder.copyTextureToBuffer({texture:plane.target.texture,aspect:plane.name==='depth'?'depth-only':'all'},{buffer:this.reader,offset:plane.offset,bytesPerRow:plane.stride},{width:plane.target.width,height:plane.target.height});
 }
 /** Read only finite configured captures after their accepted submission.
  * @returns {Promise<object>} Actual low/full/resolved/reference/composed/depth arrays.
  * @throws {Error} Native mapping failure.
  */
 async read(){await this.reader.mapAsync(GPUMapMode.READ);try{const mapped=this.reader.getMappedRange(),result={};for(const plane of this.planes){const values=[];for(let y=0;y<plane.target.height;y++){const row=plane.bytes===1?new Uint8Array(mapped,plane.offset+y*plane.stride,plane.target.width*plane.channels):new Float32Array(mapped,plane.offset+y*plane.stride,plane.target.width*plane.channels);for(const value of row)values.push(plane.bytes===1?value/255:value);}result[plane.name]=values;}return result;}finally{this.reader.unmap();}}
 /** @returns {void} Retires frozen readers before test-owned oracle/output parents. */
 destroy(){this.accepted?.destroy();this.frozen?.destroy();this.reader?.destroy();if(!this.b.destroyed)for(const texture of this.parents)this.b.releaseTextureResource(texture);this.parents.length=0;this.groups.length=0;}
}
