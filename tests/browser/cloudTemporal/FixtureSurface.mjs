import {SceneColorTarget} from '../../../src/render/gpu/SceneColorTarget.ts';

const opaqueCode=`struct Parameters {projection:mat4x4f,geometry:vec4f,color:vec4f}
@group(0) @binding(0) var<uniform> p:Parameters;
@vertex fn opaqueVertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
 let uv=array<vec2f,6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1))[i];
 let xy=vec2f(mix(-1.0,p.geometry.w,uv.x)*p.geometry.x,(uv.y*2.0-1.0)*p.geometry.y);
 return p.projection*vec4f(xy,-p.geometry.z,1);
}
struct OpaqueColor {@location(0) hdr:vec4f,@location(1) coverage:vec4f}
@fragment fn opaqueFragment()->OpaqueColor {return OpaqueColor(p.color,vec4f(1));}`;
const previewCode=`struct Vertex {@builtin(position) position:vec4f,@location(0) uv:vec2f}
@group(0) @binding(0) var source:texture_2d<f32>;
@vertex fn previewVertex(@builtin(vertex_index) i:u32)->Vertex {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i];return Vertex(vec4f(p,0,1),p*vec2f(.5,-.5)+.5);}
@fragment fn previewFragment(v:Vertex)->@location(0) vec4f {let size=vec2i(textureDimensions(source));let p=clamp(vec2i(v.uv*vec2f(size)),vec2i(0),size-1);let x=max(vec3f(0),textureLoad(source,p,0).rgb);return vec4f(pow(x/(1.0+x),vec3f(1.0/2.2)),1);}`;

/** Test-only actual geometric opaque MRT and preview. Projection comes from
 * the real Camera;depth is rasterized by vertices,never uploaded or authored
 * as a fragment depth constant. Preview is explicitly a component diagnostic.
 */
export class FixtureSurface {
 static async create(b,width,height){const owner=new FixtureSurface(b,width,height);try{await owner.prepare();return owner;}catch(error){owner.destroy();throw error;}}
 constructor(b,width,height){this.b=b;this.width=width;this.height=height;this.targets=[];this.data=new Float32Array(24);}
 async prepare(){
  const b=this.b;for(let i=0;i<3;i++){const target=new SceneColorTarget(b);this.targets.push(target);target.publish(target.prepare({width:this.width,height:this.height,format:'rgba32float'}));}this.source=this.targets[0].snapshot;this.coverage=this.targets[1].snapshot;this.output=this.targets[2].snapshot;
  this.depthTexture=b.createTextureResource({label:'C2 actual rasterized opaque depth',size:[this.width,this.height],format:'depth32float',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC});this.depth={texture:this.depthTexture,view:b.createTextureView(this.depthTexture),format:'depth32float',width:this.width,height:this.height,sampleCount:1,attachmentGeneration:1,deviceGeneration:b.deviceGeneration};
  this.buffer=b.createBufferResource({label:'C2 geometric opaque projection',size:96,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  const module=b.createShaderModule({label:'C2 geometric opaque',code:opaqueCode});this.pipeline=await b.createRenderPipelineAsync({label:'C2 geometric opaque pipeline',layout:'auto',vertex:{module,entryPoint:'opaqueVertex'},fragment:{module,entryPoint:'opaqueFragment',targets:[{format:'rgba32float'},{format:'rgba32float'}]},primitive:{topology:'triangle-list'},depthStencil:{format:'depth32float',depthWriteEnabled:true,depthCompare:'greater-equal'}});
  // Auto layouts are pipeline-exclusive. Each prepared depth-state pipeline
  // must create its own group,even though the WGSL uniform schema is identical.
  this.zeroDepthPipeline=await b.createRenderPipelineAsync({label:'Cloud temporal covered perspective far0 input',layout:'auto',vertex:{module,entryPoint:'opaqueVertex'},fragment:{module,entryPoint:'opaqueFragment',targets:[{format:'rgba32float'},{format:'rgba32float'}]},primitive:{topology:'triangle-list'},depthStencil:{format:'depth32float',depthWriteEnabled:false,depthCompare:'always'}});this.opaquePipeline=this.pipeline;
  this.opaqueGroup=await b.createBindGroup({layout:this.opaquePipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.buffer}}]});
  this.zeroDepthGroup=await b.createBindGroup({layout:this.zeroDepthPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.buffer}}]});this.group=this.opaqueGroup;
  const preview=b.createShaderModule({label:'C2 diagnostic preview',code:previewCode});this.preview=await b.createRenderPipelineAsync({label:'C2 component preview pipeline',layout:'auto',vertex:{module:preview,entryPoint:'previewVertex'},fragment:{module:preview,entryPoint:'previewFragment',targets:[{format:b.format}]},primitive:{topology:'triangle-list'}});
  this.previewGroup=await b.createBindGroup({layout:this.preview.getBindGroupLayout(0),entries:[{binding:0,resource:this.output.view}]});
  this.attachments=[{view:this.source.view,loadOp:'clear',storeOp:'store',clearValue:{r:.025,g:.05,b:.1,a:.25}},{view:this.coverage.view,loadOp:'clear',storeOp:'store',clearValue:{r:0,g:0,b:0,a:0}}];this.descriptor={label:'C2 actual opaque geometry',colorAttachments:this.attachments,depthStencilAttachment:{view:this.depth.view,depthClearValue:0,depthLoadOp:'clear',depthStoreOp:'store'}};
 }
 configure(view,distance=500,mode='left'){
  if(mode==='perspective-far-zero'){this.pipeline=this.zeroDepthPipeline;this.group=this.zeroDepthGroup;}else{this.pipeline=this.opaquePipeline;this.group=this.opaqueGroup;}
  for(let i=0;i<16;i++)this.data[i]=view.projection[i];const ortho=view.depthConvention==='reverse-z-finite-orthographic';this.data[16]=Math.abs(view.inverseProjection[0])*(ortho?1:distance);this.data[17]=Math.abs(view.inverseProjection[5])*(ortho?1:distance);this.data[18]=distance;this.data[19]=mode==='full'?1:0;this.data.set([.4,.1,.05,1],20);this.draw=mode!=='none';this.b.device.queue.writeBuffer(this.buffer,0,this.data);
 }
 encode(encoder){const pass=encoder.beginRenderPass(this.descriptor);try{if(this.draw){pass.setPipeline(this.pipeline);pass.setBindGroup(0,this.group);pass.draw(6);}}finally{pass.end();}}
 show(encoder,presentation){const pass=encoder.beginRenderPass({label:'C2 component diagnostic preview',colorAttachments:[{view:presentation,loadOp:'load',storeOp:'store'}]});try{pass.setPipeline(this.preview);pass.setBindGroup(0,this.previewGroup);pass.draw(3);}finally{pass.end();}}
 destroy(){for(const target of this.targets)target.destroy();this.targets.length=0;if(!this.b.destroyed){if(this.depthTexture)this.b.releaseTextureResource(this.depthTexture);if(this.buffer)this.b.releaseBufferResource(this.buffer);}this.depthTexture=undefined;this.buffer=undefined;this.group=undefined;this.opaqueGroup=undefined;this.zeroDepthGroup=undefined;this.previewGroup=undefined;}
}
