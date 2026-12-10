import {FixtureSurface} from '../FixtureSurface.mjs';

const thinCode=`struct P {projection:mat4x4f,geometry:vec4f,color:vec4f}
@group(0) @binding(0) var<uniform> p:P;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
 let uv=array<vec2f,6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1))[i];
 return p.projection*vec4f((uv.x*2.0-1.0)*p.geometry.x*p.geometry.w,(uv.y*2.0-1.0)*p.geometry.y,-p.geometry.z,1);
}
struct O {@location(0) color:vec4f,@location(1) coverage:vec4f}
@fragment fn fragment()->O {return O(p.color,vec4f(1));}`;

/** Actual rasterized thin geometry, narrower than one Bayer block; no authored fragment depth. */
export class TemporalSurface extends FixtureSurface {
 /** @param {object} b Existing native Backend. @param {number} width Full width. @param {number} height Full height.
  * @returns {Promise<TemporalSurface>} Real MRT/depth owner. @throws {Error} Native preparation failure after cleanup.
  */
 static async create(b,width,height){const owner=new TemporalSurface(b,width,height);try{await owner.prepare();return owner;}catch(error){owner.destroy();throw error;}}
 /** @returns {Promise<void>} Prepares the geometric thin pipeline and its own matching auto layout group. */
 async prepare(){await super.prepare();const module=this.b.createShaderModule({label:'Temporal actual thin geometry',code:thinCode});this.thinPipeline=await this.b.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:'fragment',targets:[{format:'rgba32float'},{format:'rgba32float'}]},primitive:{topology:'triangle-list'},depthStencil:{format:'depth32float',depthWriteEnabled:true,depthCompare:'greater-equal'}});this.thinGroup=await this.b.createBindGroup({layout:this.thinPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:this.buffer}}]});}
 /** @param {object} view Real Camera frame. @param {number} distance Geometry eye distance. @param {string} mode thin or original surface mode.
  * @returns {void} Updates a real geometric vertex buffer; depth remains produced by rasterization.
  */
 configure(view,distance=500,mode='none'){super.configure(view,distance,mode);if(mode==='thin'){this.pipeline=this.thinPipeline;this.group=this.thinGroup;this.data[19]=1/this.width;this.b.device.queue.writeBuffer(this.buffer,0,this.data);}}
 /** @returns {void} Retires native surface resources. */
 destroy(){this.thinGroup=undefined;this.thinPipeline=undefined;super.destroy();}
}
