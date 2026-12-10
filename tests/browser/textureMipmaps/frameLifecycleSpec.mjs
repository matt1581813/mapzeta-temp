import {createHardwareOwners} from "./hardwareAdapter.js";

describe("MapZeta texture mipmap frame ownership",()=>{
  it('isolates external mip work from an active Scene frame and retries a rejected native submit',async()=>{
    const {backend,system,generator}=await createHardwareOwners(),device=backend.device,errors=[];
    let texture,preview,prepared,readback,scope=true;
    /** Keep actual native validation separate from the deliberately injected synchronous queue boundary failure. */
    const onError=event=>errors.push(event.error.message);device.addEventListener('uncapturederror',onError);device.pushErrorScope('validation');
    try{
      texture=backend.createTextureResource({size:[4,4],format:'rgba8unorm',mipLevelCount:3,usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT});
      const pixels=new Uint8Array(64);for(let offset=0;offset<pixels.length;offset+=4)pixels.set([19,73,181,255],offset);
      device.queue.writeTexture({texture},pixels,{bytesPerRow:16,rowsPerImage:4},{width:4,height:4});
      preview=backend.createTextureResource({size:[2,2],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT});
      prepared=await generator.prepare({texture});const auxiliary=backend.createTextureWorkEncoder(),scene=backend.beginFrame();
      const pass=scene.beginRenderPass({colorAttachments:[{view:backend.createTextureView(preview),loadOp:'clear',storeOp:'store',clearValue:{r:0,g:0,b:0,a:1}}]});pass.end();
      generator.encode(prepared,auxiliary);
      expect(()=>backend.createTextureWorkEncoder()).toThrowError(/active Scene frame/);
      expect(()=>backend.submitTextureWork(auxiliary)).toThrowError(/active Scene frame/);
      expect(backend.frameActive).toBeTrue();expect(backend.frameSubmissionSerial).toBe(0);backend.endFrame();expect(backend.frameSubmissionSerial).toBe(1);
      const nativeSubmit=device.queue.submit,failure=new Error('intentional auxiliary submit boundary failure');
      /** A single native boundary rejection preserves the real encoder/finish path;no mip or lifecycle behavior is mocked. */
      device.queue.submit=()=>{throw failure;};
      try{expect(()=>backend.submitTextureWork(auxiliary)).toThrow(failure);}finally{device.queue.submit=nativeSubmit;}
      expect(backend.frameActive).toBeFalse();expect(backend.frameSubmissionSerial).toBe(1);generator.release(prepared);prepared=undefined;
      const retried=await generator.generate({texture});expect(retried.submitted).toBeTrue();expect(retried.passCount).toBe(2);expect(backend.frameSubmissionSerial).toBe(1);expect(backend.textureMipmapViewCount).toBe(3);
      readback=backend.createBufferResource({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const copy=backend.beginFrame();copy.copyTextureToBuffer({texture,mipLevel:2},{buffer:readback,bytesPerRow:256},{width:1,height:1});backend.endFrame();
      await readback.mapAsync(GPUMapMode.READ);expect(Array.from(new Uint8Array(readback.getMappedRange()).slice(0,4))).toEqual([19,73,181,255]);readback.unmap();backend.releaseBufferResource(readback);readback=undefined;
      backend.releaseTextureResource(texture);texture=undefined;backend.releaseTextureResource(preview);preview=undefined;system.destroy();expect(backend.frameSubmissionSerial).toBe(2);expect(backend.resources.resourceCount).toBe(0);expect(backend.textureCount).toBe(0);expect(backend.bufferCount).toBe(0);expect(backend.textureMipmapViewCount).toBe(0);expect(await device.popErrorScope()).toBeNull();scope=false;expect(errors).toEqual([]);
    }finally{if(backend.frameActive)backend.abortFrame();if(prepared!==undefined)generator.release(prepared);if(readback!==undefined)backend.releaseBufferResource(readback);if(texture!==undefined)backend.releaseTextureResource(texture);if(preview!==undefined)backend.releaseTextureResource(preview);if(scope)await device.popErrorScope();device.removeEventListener('uncapturederror',onError);system.destroy();backend.destroy();}
  });

  it("uses the real frame encoder and survives immediate caller retirement after encoding",async()=>{
    const {backend,system,generator}=await createHardwareOwners(),errors=[];let prepared,readback,scope=true;
    /** Observe actual native validation, independently from the borrowed mipmap receipt. */
    const onError=event=>{errors.push(event.error.message);};backend.device.addEventListener("uncapturederror",onError);backend.device.pushErrorScope("validation");
    try{
      const texture=backend.createTextureResource({size:{width:4,height:4,depthOrArrayLayers:1},format:"rgba8unorm",mipLevelCount:3,usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT}),pixels=new Uint8Array(64);for(let i=0;i<pixels.length;i+=4)pixels.set([17,83,211,255],i);backend.device.queue.writeTexture({texture},pixels,{bytesPerRow:16,rowsPerImage:4},{width:4,height:4,depthOrArrayLayers:1});
      prepared=await generator.prepare({texture});readback=backend.createBufferResource({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const encoder=backend.beginFrame();generator.encode(prepared,encoder);encoder.copyTextureToBuffer({texture,mipLevel:2},{buffer:readback,bytesPerRow:256,rowsPerImage:1},{width:1,height:1,depthOrArrayLayers:1});
      expect(generator.release(prepared)).toBeTrue();prepared=undefined;backend.releaseTextureResource(texture);expect(backend.textureMipmapViewCount).toBe(0);expect(backend.resources.textureCount).toBe(0);backend.endFrame();
      await readback.mapAsync(GPUMapMode.READ);expect(Array.from(new Uint8Array(readback.getMappedRange()).slice(0,4))).toEqual([17,83,211,255]);readback.unmap();backend.releaseBufferResource(readback);readback=undefined;system.destroy();expect(backend.resources.resourceCount).toBe(0);expect(backend.frameSubmissionSerial).toBe(1);expect(await backend.device.popErrorScope()).toBeNull();scope=false;expect(errors).toEqual([]);
    }finally{if(backend.frameActive)backend.abortFrame();if(prepared!==undefined)generator.release(prepared);if(readback!==undefined)backend.releaseBufferResource(readback);if(scope)await backend.device.popErrorScope();backend.device.removeEventListener("uncapturederror",onError);system.destroy();backend.destroy();}
  });
});
