import test from 'node:test';
import assert from 'node:assert/strict';
import {FixtureSurface} from '../../../browser/cloudTemporal/FixtureSurface.mjs';
import {Camera} from '../../../../src/render/scene/Camera.ts';

globalThis.GPUTextureUsage={COPY_SRC:1,TEXTURE_BINDING:4,RENDER_ATTACHMENT:16};
globalThis.GPUBufferUsage={COPY_DST:8,UNIFORM:64};

/** Represent only the two WebGPU native provenance rules implicated by the failed run.
 * Actual FixtureSurface.prepare/configure/encode and SceneColorTarget remain the real implementations.
 */
class NativeBoundary {
 /** Create native identity ledgers;no fixture configuration or rendering algorithm is copied. */
 constructor(){
  this.deviceGeneration=1;this.destroyed=false;this.format='bgra8unorm';this.textures=new Set();this.buffers=new Set();this.pipelines=[];this.groups=[];this.frames=[];this.writes=0;this.layoutOwners=new WeakMap();this.groupLayouts=new WeakMap();this.pipelineLayouts=new WeakMap();
  this.device={limits:{maxTextureDimension2D:8192},queue:{writeBuffer:()=>{this.writes++;}},createPipelineLayout:descriptor=>this.createPipelineLayout(descriptor)};
 }
 /** Create a native texture identity required by the real SceneColorTarget boundary.
  * @param {GPUTextureDescriptor} descriptor Real target descriptor.
  * @returns {{descriptor:GPUTextureDescriptor}} Native-only identity token.
  */
 createTextureResource(descriptor){const texture={descriptor};this.textures.add(texture);return texture;}
 /** @param {object} texture Native texture token. @returns {{texture:object}} Native view identity. */
 createTextureView(texture){return {texture};}
 /** @param {object} texture Native owner being retired. @returns {void} Drops that owner. */
 releaseTextureResource(texture){assert.equal(this.textures.delete(texture),true);}
 /** @param {GPUBufferDescriptor} descriptor Real uniform descriptor. @returns {{descriptor:GPUBufferDescriptor}} Native buffer token. */
 createBufferResource(descriptor){const buffer={descriptor};this.buffers.add(buffer);return buffer;}
 /** @param {object} buffer Native uniform owner. @returns {void} Drops that owner. */
 releaseBufferResource(buffer){assert.equal(this.buffers.delete(buffer),true);}
 /** @param {GPUShaderModuleDescriptor} descriptor Actual fixture WGSL. @returns {{descriptor:GPUShaderModuleDescriptor}} External module token. */
 createShaderModule(descriptor){return {descriptor};}
 /** Reject a pipeline-default exclusive layout at the actual createPipelineLayout boundary.
  * @param {{bindGroupLayouts:object[]}} descriptor Real layout descriptor supplied by the fixture.
  * @returns {{descriptor:object}} Explicit native layout token when legal.
  * @throws {Error} GPU_DEFAULT_LAYOUT_REUSE for an auto-derived exclusive layout.
  */
 createPipelineLayout(descriptor){for(const layout of descriptor.bindGroupLayouts)if(this.layoutOwners.has(layout)){const error=new Error('A default pipeline layout is exclusive and cannot create an explicit layout');error.code='GPU_DEFAULT_LAYOUT_REUSE';throw error;}return {descriptor};}
 /** Record real pipeline descriptors and produce distinct exclusive layouts for each auto pipeline.
  * @param {GPURenderPipelineDescriptor} descriptor Actual prepared pipeline configuration.
  * @returns {Promise<{descriptor:GPURenderPipelineDescriptor,getBindGroupLayout:Function}>} Native pipeline boundary token.
  */
 async createRenderPipelineAsync(descriptor){const layout={},pipeline={descriptor,getBindGroupLayout(index){assert.equal(index,0);return layout;}};if(descriptor.layout==='auto')this.layoutOwners.set(layout,pipeline);this.pipelineLayouts.set(pipeline,layout);this.pipelines.push(pipeline);return pipeline;}
 /** Bind a group to the actual supplied native layout identity.
  * @param {GPUBindGroupDescriptor} descriptor Actual fixture group configuration.
  * @returns {Promise<{descriptor:GPUBindGroupDescriptor}>} Native group token.
  */
 async createBindGroup(descriptor){const group={descriptor};this.groupLayouts.set(group,descriptor.layout);this.groups.push(group);return group;}
 /** Create only the native encoder/pass boundary;pipeline/group identity is checked at actual encoding calls.
  * @returns {{beginRenderPass:Function}} Native encoder token.
  */
 encoder(){const boundary=this;return {beginRenderPass(descriptor){let pipeline,group,vertices=0;return {setPipeline(value){pipeline=value;},setBindGroup(index,value){assert.equal(index,0);if(boundary.groupLayouts.get(value)!==boundary.pipelineLayouts.get(pipeline)){const error=new Error('Auto bind group belongs to another pipeline');error.code='GPU_AUTO_BIND_GROUP_OWNER';throw error;}group=value;},draw(count){vertices+=count;},end(){boundary.frames.push({descriptor,pipeline,group,vertices});}};}};}
}

test('actual FixtureSurface.prepare creates independent legal auto pipeline/group pairs',async()=>{
 const backend=new NativeBoundary(),surface=await FixtureSurface.create(backend,16,16);
 try{assert.equal(backend.pipelines.length,3);assert.equal(backend.groups.length,3);assert.equal(surface.opaquePipeline.descriptor.layout,'auto');assert.equal(surface.zeroDepthPipeline.descriptor.layout,'auto');assert.notEqual(surface.opaquePipeline,surface.zeroDepthPipeline);assert.notEqual(surface.opaqueGroup,surface.zeroDepthGroup);assert.equal(surface.opaqueGroup.descriptor.layout,surface.opaquePipeline.getBindGroupLayout(0));assert.equal(surface.zeroDepthGroup.descriptor.layout,surface.zeroDepthPipeline.getBindGroupLayout(0));assert.equal(surface.opaquePipeline.descriptor.depthStencil.depthWriteEnabled,true);assert.equal(surface.zeroDepthPipeline.descriptor.depthStencil.depthWriteEnabled,false);assert.equal(surface.zeroDepthPipeline.descriptor.depthStencil.depthCompare,'always');assert.equal(surface.opaqueGroup.descriptor.entries[0].resource.buffer,surface.zeroDepthGroup.descriptor.entries[0].resource.buffer);}
 finally{surface.destroy();}assert.equal(backend.textures.size,0);assert.equal(backend.buffers.size,0);
});
test('actual configure/encode switches both pipeline and its own group,then restores without new native owners',async()=>{
 const backend=new NativeBoundary(),surface=await FixtureSurface.create(backend,16,16),view=new Camera(16,16).frameView,encoder=backend.encoder();
 try{surface.configure(view,200,'left');surface.encode(encoder);surface.configure(view,200,'perspective-far-zero');surface.encode(encoder);surface.configure(view,200,'left');surface.encode(encoder);surface.configure(view,200,'none');surface.encode(encoder);assert.equal(backend.frames.length,4);assert.equal(backend.frames[0].pipeline,surface.opaquePipeline);assert.equal(backend.frames[0].group,surface.opaqueGroup);assert.equal(backend.frames[1].pipeline,surface.zeroDepthPipeline);assert.equal(backend.frames[1].group,surface.zeroDepthGroup);assert.equal(backend.frames[2].pipeline,surface.opaquePipeline);assert.equal(backend.frames[2].group,surface.opaqueGroup);assert.deepEqual(backend.frames.map(frame=>frame.vertices),[6,6,6,0]);assert.equal(backend.pipelines.length,3);assert.equal(backend.groups.length,3);}
 finally{surface.destroy();}assert.equal(surface.opaqueGroup,undefined);assert.equal(surface.zeroDepthGroup,undefined);assert.equal(backend.textures.size,0);assert.equal(backend.buffers.size,0);
});
test('native boundary rejects the failed default-layout reuse and a foreign auto-pipeline bind group',async()=>{
 const backend=new NativeBoundary(),surface=await FixtureSurface.create(backend,16,16);
 try{assert.throws(()=>backend.device.createPipelineLayout({bindGroupLayouts:[surface.opaquePipeline.getBindGroupLayout(0)]}),error=>error.code==='GPU_DEFAULT_LAYOUT_REUSE');const pass=backend.encoder().beginRenderPass(surface.descriptor);pass.setPipeline(surface.opaquePipeline);assert.throws(()=>pass.setBindGroup(0,surface.zeroDepthGroup),error=>error.code==='GPU_AUTO_BIND_GROUP_OWNER');pass.setBindGroup(0,surface.opaqueGroup);pass.draw(6);pass.end();}
 finally{surface.destroy();}
});
