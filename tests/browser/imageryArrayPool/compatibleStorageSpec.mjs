import {createHardwareOwners} from './hardwareAdapter.js';
import {ImageryTextureArrayPool} from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';

/** @private Encode an independent native textureLoad oracle for two actual retained sampling views.
 * @param {GPUDevice} device Actual hardware device.
 * @param {GPUCommandEncoder} encoder Existing caller-owned frame encoder.
 * @param {object} left Actual residency:bank.view and layer.
 * @param {object} right Actual residency:bank.view and layer.
 * @param {number} level Original source mip to read.
 * @returns {()=>Promise<number[]>} Eight native f32 values;temporary buffers retire after mapping.
 * @throws Actual native creation,encoding or mapping failure.
 */
function _captureViews(device,encoder,left,right,level){
  const module=device.createShaderModule({code:`
@group(0) @binding(0) var left:texture_2d_array<f32>;
@group(0) @binding(1) var right:texture_2d_array<f32>;
@group(0) @binding(2) var<storage,read_write> values:array<vec4f,2>;
@group(0) @binding(3) var<uniform> selected:vec4u;
@compute @workgroup_size(1) fn main(){
 values[0]=textureLoad(left,vec2u(0),selected.x,selected.z);
 values[1]=textureLoad(right,vec2u(0),selected.y,selected.z);
}`}),pipeline=device.createComputePipeline({layout:'auto',compute:{module,entryPoint:'main'}}),storage=device.createBuffer({size:32,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),uniform=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),readback=device.createBuffer({size:32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  device.queue.writeBuffer(uniform,0,new Uint32Array([left.layer,right.layer,level,0]));
  const pass=encoder.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:left.bank.view},{binding:1,resource:right.bank.view},{binding:2,resource:{buffer:storage}},{binding:3,resource:{buffer:uniform}}]}));pass.dispatchWorkgroups(1);pass.end();encoder.copyBufferToBuffer(storage,0,readback,0,32);
  /** Map only after the real caller submits;the oracle never waits for queue-idle. */
  return async()=>{try{await readback.mapAsync(GPUMapMode.READ);const values=Array.from(new Float32Array(readback.getMappedRange()));readback.unmap();return values;}finally{storage.destroy();uniform.destroy();readback.destroy();}};
}

/** @private Write a fixed independent mip input through the real native queue.
 * @param {GPUDevice} device Actual hardware device. @param {GPUTexture} texture Caller-owned source.
 * @param {number} level Fixed mip index. @param {number} size Fixed side length at that mip.
 * @param {number} value Encoded RGB byte;alpha255.
 * @returns No value;the source bytes remain distinct from the other color profile.
 */
function _writeMip(device,texture,level,size,value){const pixels=new Uint8Array(size*size*4);for(let index=0;index<pixels.length;index+=4)pixels.set([value,value,value,255],index);device.queue.writeTexture({texture,mipLevel:level},pixels,{bytesPerRow:size*4},[size,size]);}

/** @private Register a real caller-owned raw texture with the currently chosen pool rather than a retired fixture pool.
 * @param {object} owners Native backend and textures array owning eventual source retirement.
 * @param {ImageryTextureArrayPool} pool Actual current budgeted pool.
 * @param {string} label Debug source identity.
 * @returns {object} Native texture and its source receipt issued by this pool.
 * @throws Actual native creation or registration failure.
 */
function _rawSource(owners,pool,label){const texture=owners.backend.createTextureResource({label,size:[4,4],format:'rgba8unorm',usage:GPUTextureUsage.COPY_SRC|GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING});owners.textures.push(texture);return {texture,source:pool.registerSource({texture,sampler:{minFilter:'nearest',magFilter:'nearest',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'}})};}

/** @private Release actual sources only after both logical view aliases and their native parent retire.
 * @param {object} owners Actual Backend/pool/generator/native textures/error observation.
 * @param {ImageryTextureArrayPool} pool Pool used by this test,possibly a separately budgeted instance.
 * @returns {Promise<void>} Native error scope and final owner checks.
 * @throws Actual GPU/resource assertion failures.
 */
async function _close(owners,pool){const {backend}=owners;if(backend.frameActive)backend.abortFrame();pool.destroy();owners.pool.destroy();owners.generator.destroy();for(const texture of owners.textures)backend.releaseTextureResource(texture);expect(backend.resources.resourceCount).toBe(0);expect(backend.resources.textureCount).toBe(0);expect(await backend.device.popErrorScope()).toBeNull();expect(owners.errors).toEqual([]);backend.device.removeEventListener('uncapturederror',owners.receive);backend.destroy();}

describe('Scene/ImageryCompatibleStorage',function(){
  /** Equal encoded base bytes and deliberately unequal mip bytes prove correct view decoding and independent layer contents. */
  it('keeps independent raw and sRGB mip chains in one storage bank with correct actual sampling',async function(){
    const owners=await createHardwareOwners(),{backend,pool}=owners;backend.device.pushErrorScope('validation');
    try{
      const raw=owners.owner('compatibleRaw',4,'nearest',undefined,2),linearTexture=backend.createTextureResource({size:[4,4],format:'rgba8unorm-srgb',mipLevelCount:2,usage:GPUTextureUsage.COPY_SRC|GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING});owners.textures.push(linearTexture);
      const linear=pool.registerSource({texture:linearTexture,sampler:{minFilter:'nearest',magFilter:'nearest',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'}});
      _writeMip(backend.device,raw.texture,0,4,128);_writeMip(backend.device,raw.texture,1,2,64);_writeMip(backend.device,linearTexture,0,4,128);_writeMip(backend.device,linearTexture,1,2,192);
      await pool.ensureResident([raw.source,linear]);const left=pool.getResidency(raw.source),right=pool.getResidency(linear);expect(left.bank.texture).toBe(right.bank.texture);expect(left.bank.view).not.toBe(right.bank.view);expect(left.layer).not.toBe(right.layer);expect(pool.statistics.banks).toBe(1);
      const encoder=backend.beginFrame(),baseRead=_captureViews(backend.device,encoder,left,right,0),mipRead=_captureViews(backend.device,encoder,left,right,1);backend.endFrame();const base=await baseRead(),mip=await mipRead();
      expect(Math.abs(base[0]-128/255)).toBeLessThan(1e-6);expect(Math.abs(base[4]-0.21586050011389926)).toBeLessThan(1e-3);expect(Math.abs(mip[0]-64/255)).toBeLessThan(1e-6);expect(Math.abs(mip[4]-0.5271151257058131)).toBeLessThan(1e-3);expect(base[3]).toBe(1);expect(base[7]).toBe(1);expect(mip[3]).toBe(1);expect(mip[7]).toBe(1);
    }finally{await _close(owners,pool);}
  });

  /** Fill one actual raw bank,then prove a new raw source uses the otherwise spare sRGB bank capacity without evicting any pinned source. */
  it('uses compatible spare capacity within two actual native banks with all old sources retained',async function(){
    const owners=await createHardwareOwners(),{backend}=owners;backend.device.pushErrorScope('validation');let pool=owners.pool;const held=[];
    try{
      const seed=owners.owner('capacityProbe',4,'nearest');await pool.ensureResident([seed.source]);const layers=pool.getResidency(seed.source).bank.layers,bytes=pool.statistics.allocatedBytes;pool.destroy();pool=new ImageryTextureArrayPool({backend,maximumBytes:bytes*2});
      const raw=[];for(let index=0;index<layers;index++)raw.push(_rawSource(owners,pool,'pinnedRaw'+index).source);
      pool.retainBatch(raw);held.push(raw);await pool.ensureResident(raw);
      const linearTexture=backend.createTextureResource({size:[4,4],format:'rgba8unorm-srgb',usage:GPUTextureUsage.COPY_SRC|GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING});owners.textures.push(linearTexture);_writeMip(backend.device,linearTexture,0,4,128);
      const linear=pool.registerSource({texture:linearTexture,sampler:{minFilter:'nearest',magFilter:'nearest',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'}});pool.retainBatch([linear]);held.push([linear]);await pool.ensureResident([linear]);const retained=pool.getResidency(raw[0]);
      const newcomer=_rawSource(owners,pool,'newRaw');_writeMip(backend.device,newcomer.texture,0,4,64);const next=newcomer.source;expect(pool.releaseUnusedResidencies()).toBe(0);pool.retainBatch([next]);held.push([next]);await pool.ensureResident([next]);
      expect(pool.statistics.banks).toBe(2);expect(pool.statistics.allocatedBytes).toBe(bytes*2);expect(pool.statistics.residentLayers).toBe(layers+2);expect(pool.getResidency(raw[0])).toBe(retained);const a=pool.getResidency(next),b=pool.getResidency(linear);expect(a.bank.texture).toBe(b.bank.texture);expect(a.layer).not.toBe(b.layer);
      const encoder=backend.beginFrame(),read=_captureViews(backend.device,encoder,a,b,0);backend.endFrame();const actual=await read();expect(Math.abs(actual[0]-64/255)).toBeLessThan(1e-6);expect(Math.abs(actual[4]-0.21586050011389926)).toBeLessThan(1e-3);
    }finally{for(const sources of held)pool.releaseBatch(sources);await _close(owners,pool);}
  });
});
