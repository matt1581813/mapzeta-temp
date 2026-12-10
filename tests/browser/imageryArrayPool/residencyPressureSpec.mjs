import {createHardwareOwners} from './hardwareAdapter.js';

/** @private Capture both complete2x2layers in the caller's actual frame before a later slot overwrite.
 * @param {GPUDevice} device Actual native device.
 * @param {GPUCommandEncoder} encoder Caller-owned open frame encoder.
 * @param {GPUTextureView} view Actual retained array bank view.
 * @param {number[]} layers Pinned and evictable physical layer indices.
 * @returns {()=>Promise<Uint8Array>} Readback after the caller submits;temporary native buffers close after mapping.
 * @throws Actual native creation or mapping failure.
 */
function _capturePair(device,encoder,view,layers){
  const module=device.createShaderModule({code:`
@group(0) @binding(0) var source: texture_2d_array<f32>;
@group(0) @binding(1) var<storage,read_write> result: array<u32,8>;
@group(0) @binding(2) var<uniform> selected: vec4u;
@compute @workgroup_size(1) fn main(){
  for(var i=0u;i<4u;i++){
    result[i]=pack4x8unorm(textureLoad(source,vec2u(i%2u,i/2u),selected.x,0));
    result[i+4u]=pack4x8unorm(textureLoad(source,vec2u(i%2u,i/2u),selected.y,0));
  }
}`}),pipeline=device.createComputePipeline({layout:'auto',compute:{module,entryPoint:'main'}}),storage=device.createBuffer({size:32,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),uniform=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),readback=device.createBuffer({size:32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  device.queue.writeBuffer(uniform,0,new Uint32Array([...layers,0,0]));const pass=encoder.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:view},{binding:1,resource:{buffer:storage}},{binding:2,resource:{buffer:uniform}}]}));pass.dispatchWorkgroups(1);pass.end();encoder.copyBufferToBuffer(storage,0,readback,0,32);
  /** Map only after the enclosing actual frame submits;there is no queue-idle wait or replay. */
  return async()=>{try{await readback.mapAsync(GPUMapMode.READ);const bytes=new Uint8Array(readback.getMappedRange().slice(0));readback.unmap();return bytes;}finally{storage.destroy();uniform.destroy();readback.destroy();}};
}

describe('Scene/ImageryArrayResidencyPressure',function(){
  /** Reclamation changes only unretained slots;both sides of the native queue boundary must preserve actual pixels. */
  it('reclaims cached residency without retiring its source and preserves pinned and old-frame pixels',async function(){
    const owners=await createHardwareOwners(),{backend,pool}=owners;backend.device.pushErrorScope('validation');let held;
    try{
      const aPixels=Uint8Array.from({length:16},(_,i)=>20+i*7),bPixels=Uint8Array.from({length:16},(_,i)=>40+i*9),cPixels=Uint8Array.from({length:16},(_,i)=>230-i*11),a=owners.owner('pressurePinned',2,'nearest',aPixels),b=owners.owner('pressureCached',2,'nearest',bPixels);await pool.ensureResident([a.source,b.source]);pool.retainBatch([a.source]);held=[a.source];const pinned=pool.getResidency(a.source),cached=pool.getResidency(b.source),bank=pinned.bank;
      const oldEncoder=backend.beginFrame(),oldRead=_capturePair(backend.device,oldEncoder,bank.view,[pinned.layer,cached.layer]);expect(pool.releaseUnusedResidencies()).toBe(1);expect(pool.getResidency(a.source)).toBe(pinned);expect(pool.getResidency(b.source)).toBeUndefined();expect(pool.sourceCount).toBe(2);
      const c=owners.owner('pressureReplacement',2,'nearest',cPixels),pending=pool.ensureResident([c.source]);await Promise.resolve();await Promise.resolve();expect(pool.statistics.copySubmissions).toBe(1);expect(pool.getResidency(c.source).layer).toBe(cached.layer);backend.endFrame();await pending;expect(await oldRead()).toEqual(Uint8Array.from([...aPixels,...bPixels]));
      const current=pool.getResidency(c.source),nextEncoder=backend.beginFrame(),nextRead=_capturePair(backend.device,nextEncoder,bank.view,[pinned.layer,current.layer]);backend.endFrame();expect(await nextRead()).toEqual(Uint8Array.from([...aPixels,...cPixels]));expect(current.bank).toBe(bank);expect(pool.getResidency(a.source)).toBe(pinned);expect(pool.statistics.banks).toBe(1);expect(pool.sourceCount).toBe(3);expect(backend.frameSubmissionSerial).toBe(2);
    }finally{
      if(backend.frameActive)backend.endFrame();if(held!==undefined)pool.releaseBatch(held);pool.destroy();owners.generator.destroy();for(const texture of owners.textures)backend.releaseTextureResource(texture);expect(backend.resources.resourceCount).toBe(0);expect(backend.resources.textureCount).toBe(0);expect(await backend.device.popErrorScope()).toBeNull();expect(owners.errors).toEqual([]);backend.device.removeEventListener('uncapturederror',owners.receive);backend.destroy();
    }
  });
});
