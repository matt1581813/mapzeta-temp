import {ImageryReprojection} from "../../../src/render/globe/imagery/ImageryReprojection.js";
import {readMip,findMismatch,maximumDelta,createReferenceOutput,createBoxAverage,createPatternImage,createHardwareOwners,finishHardwareAudit} from "./originalHardwareSpec.mjs";

/** @private Independent standard sRGB transfer, used on observed native bytes to feed the original CPU sampling oracle. */
function decodeChannels(pixels){return Float64Array.from(pixels,(byte,index)=>{if(index%4===3)return byte;const value=byte/255;return 255*(value<=0.04045?value/12.92:((value+0.055)/1.055)**2.4);});}
/** @private Convert the independent linear-light filtering result to the native sRGB target storage representation. */
function encodeChannels(values){return Float64Array.from(values,(channel,index)=>{if(index%4===3)return channel;const value=channel/255;return 255*(value<=0.0031308?12.92*value:1.055*value**(1/2.4)-0.055);});}

describe("MapZeta imagery reprojection profiles and actual-frame retirement",function(){
  it("retains the independent linear-light reference and native sRGB mip chain",async function(){
    const owners=await createHardwareOwners(),{backend,system}=owners,textures=[];let reprojection,prepared;
    try{
      const size=64,rectangle={west:-0.5,south:0,east:0.5,north:1.45};
      const source=backend.createTextureResource({size:{width:size,height:size,depthOrArrayLayers:1},format:"rgba8unorm-srgb",mipLevelCount:1,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC|GPUTextureUsage.COPY_DST}),output=backend.createTextureResource({size:{width:size,height:size,depthOrArrayLayers:1},format:"rgba8unorm-srgb",mipLevelCount:7,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC|GPUTextureUsage.RENDER_ATTACHMENT});textures.push(source,output);
      // Every row crosses a dark/bright edge so this fixture distinguishes linear-light filtering; the original coarse bands rarely interpolate that edge at 64px.
      const pattern=createPatternImage(size,size).data;for(let y=0;y<size;y++)for(let x=0;x<size;x++){const offset=(y*size+x)*4,bright=(y&1)!==0;pattern[offset]=bright?255:0;pattern[offset+1]=bright?220:16;pattern[offset+2]=bright?0:240;}
      backend.device.queue.writeTexture({texture:source},pattern,{bytesPerRow:size*4},{width:size,height:size});const sourcePixels=await readMip(backend.device,source,0,size,size),decoded=decodeChannels(sourcePixels);
      reprojection=new ImageryReprojection({backend,mipmaps:system.generator,colorProfile:"linear-lighting"});prepared=await reprojection.prepare({sourceTexture:source,outputTexture:output,rectangle});expect(prepared.passCount).toBe(7);const encoder=backend.createTextureWorkEncoder();reprojection.encode(prepared,encoder);backend.submitTextureWork(encoder);reprojection.release(prepared);prepared=undefined;
      const expected=encodeChannels(createReferenceOutput(decoded,size,size,rectangle)),pixels=await readMip(backend.device,output,0,size,size),mismatch=findMismatch(pixels,expected,2);expect(mismatch).withContext(`linear profile mip0 mismatch ${JSON.stringify(mismatch)}`).toBeUndefined();
      const legacyFiltered=createReferenceOutput(sourcePixels,size,size,rectangle),profileDifference=maximumDelta(expected,legacyFiltered);expect(profileDifference).toBeGreaterThan(10);
      let width=size,height=size,previous=pixels,largestMipDelta=0;
      for(let level=1;level<7;level++){const expectedMip=encodeChannels(createBoxAverage(decodeChannels(previous),width,height));width=Math.max(1,width>>1);height=Math.max(1,height>>1);const mip=await readMip(backend.device,output,level,width,height),delta=maximumDelta(mip,expectedMip);largestMipDelta=Math.max(largestMipDelta,delta);expect(findMismatch(mip,expectedMip,2)).withContext(`linear profile mip ${level} maximum delta ${delta}`).toBeUndefined();previous=mip;}
      self.reprojectionMetrics.push({profile:"linear-lighting",baseMaximumDelta:maximumDelta(pixels,expected),largestMipDelta,discriminationFromLegacy:profileDifference});
    }finally{if(prepared!==undefined)reprojection?.release(prepared);reprojection?.destroy();for(const texture of textures)backend.releaseTextureResource(texture);system.destroy();expect(backend.resources.resourceCount).toBe(0);expect(backend.resources.textureCount).toBe(0);await finishHardwareAudit(owners.audit,backend);backend.destroy();}
  });
  it("keeps actual encoded textures/rows alive when caller and reprojection retire before frame submission",async function(){
    const owners=await createHardwareOwners(),{backend,system}=owners;let reprojection,prepared,source,output,readback;
    try{
      const color=[17,83,211,255],pixels=Uint8Array.from({length:8*8*4},(_,index)=>color[index%4]);source=backend.createTextureResource({size:{width:8,height:8,depthOrArrayLayers:1},format:"rgba8unorm",mipLevelCount:1,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});output=backend.createTextureResource({size:{width:8,height:8,depthOrArrayLayers:1},format:"rgba8unorm",mipLevelCount:4,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});backend.device.queue.writeTexture({texture:source},pixels,{bytesPerRow:32},{width:8,height:8});
      reprojection=new ImageryReprojection({backend,mipmaps:system.generator});prepared=await reprojection.prepare({sourceTexture:source,outputTexture:output,rectangle:{west:0,south:-0.5,east:1,north:0.8}});readback=backend.device.createBuffer({size:256,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});const encoder=backend.beginFrame();reprojection.encode(prepared,encoder);encoder.copyTextureToBuffer({texture:output,mipLevel:3},{buffer:readback,bytesPerRow:256},{width:1,height:1,depthOrArrayLayers:1});
      reprojection.release(prepared);prepared=undefined;reprojection.destroy();backend.releaseTextureResource(source);source=undefined;backend.releaseTextureResource(output);output=undefined;backend.endFrame();await readback.mapAsync(GPUMapMode.READ);const actual=Array.from(new Uint8Array(readback.getMappedRange(),0,4));readback.unmap();expect(actual).toEqual(color);expect(backend.frameSubmissionSerial).toBe(1);expect(backend.resources.textureCount).toBe(0);self.reprojectionMetrics.push({case:"actual-frame-retirement",pixel:actual,sceneSubmitSerial:backend.frameSubmissionSerial});
    }finally{if(backend.frameActive)backend.abortFrame();if(prepared!==undefined)reprojection?.release(prepared);reprojection?.destroy();if(source!==undefined)backend.releaseTextureResource(source);if(output!==undefined)backend.releaseTextureResource(output);readback?.destroy();system.destroy();expect(backend.resources.resourceCount).toBe(0);expect(backend.resources.textureCount).toBe(0);await finishHardwareAudit(owners.audit,backend);backend.destroy();}
  });
});
