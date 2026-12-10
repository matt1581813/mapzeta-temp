import {WebGPUBackend} from '../../../src/render/gpu/WebGPUBackend.ts';
import {CloudTextureSet} from '../../../src/render/features/volume/clouds/CloudTextureSet.ts';

/** Probe only the exact second CloudTextureSet sampler failure branch on the real native owner.
 * @param {OffscreenCanvas} canvas Page-transferred native canvas.
 * @returns {Promise<object>} Actual descriptor order,registered identity/release and before/after ownership counters.
 * @throws {Error} Unexpected native/preparation failure.
 */
async function run(canvas){
 const backend=await WebGPUBackend.create(canvas,{width:8,height:8,clearColor:[0,0,0,1]},{r:0,g:0,b:0,a:1}),device=backend.device,errors=[],samplers=[],releases=[],create=backend.createSamplerResource,release=backend.releaseSamplerResource;
 device.addEventListener('uncapturederror',event=>errors.push(event.error.message));let linearRef;
 backend.createSamplerResource=function(descriptor){const row={ordinal:samplers.length+1,descriptor:{...descriptor},injected:false};samplers.push(row);if(descriptor.addressModeU==='repeat'&&descriptor.minFilter==='nearest'){row.injected=true;throw new Error('Injected CloudTextureSet repeat-nearest sampler failure');}const sampler=create.call(this,descriptor),reference=this.resources.get(sampler);row.resourceId=reference.id;if(descriptor.addressModeU==='repeat'&&descriptor.minFilter==='linear'){linearRef=reference;row.liveAtCreation=reference.live;}return sampler;};
 backend.releaseSamplerResource=function(sampler){const reference=this.resources.get(sampler);releases.push({id:reference.id,liveBefore:reference.live});return release.call(this,sampler);};
 let weather,turbulence,report,scopeActive=false;
 try{
  const source=new ImageData(new Uint8ClampedArray(16).fill(255),2,2);weather=await createImageBitmap(source,{premultiplyAlpha:'none',colorSpaceConversion:'none'});turbulence=await createImageBitmap(source,{premultiplyAlpha:'none',colorSpaceConversion:'none'});const response=await fetch('/dist/assets/stbn.bin');if(!response.ok)throw new Error('Fixed STBN payload is missing.');const stbn=new Uint8Array(await response.arrayBuffer()),volume={data:new Uint8Array(24),width:2,height:3,depth:4};
  const before={textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount};let rejected=false;device.pushErrorScope('validation');scopeActive=true;
  try{const unexpected=await CloudTextureSet.create(backend,{weather,turbulence,shape:volume,detail:volume,stbn:{data:stbn,width:128,height:128,depth:64}});unexpected.destroy();}catch(error){rejected=error.message==='Injected CloudTextureSet repeat-nearest sampler failure';}
  const scoped=await device.popErrorScope();scopeActive=false;if(scoped)errors.push(scoped.message);
  report={scope:'Only exact repeat-nearest resource-preparation failure;no320-query/oracle/stable-frame rerun.',rejected,before,after:{textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount},samplers,releases,linearSampler:{id:linearRef?.id,liveAfterFailure:linearRef?.live,nativeReferenceCleared:linearRef?.resource===undefined},errors,adapter:{vendor:device.adapterInfo.vendor,architecture:device.adapterInfo.architecture,description:device.adapterInfo.description}};
 }finally{if(scopeActive){const error=await device.popErrorScope();if(error)errors.push(error.message);}weather?.close();turbulence?.close();backend.createSamplerResource=create;backend.releaseSamplerResource=release;backend.destroy();}
 report.final={textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount};return report;
}
self.onmessage=async event=>{try{self.postMessage({result:await run(event.data.canvas)});}catch(error){self.postMessage({error:error.stack??String(error)});}finally{self.close();}};
