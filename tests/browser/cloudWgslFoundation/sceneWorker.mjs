import {WebGPUBackend} from '../../../src/render/gpu/WebGPUBackend.ts';
import {CloudTextureSet} from '../../../src/render/features/volume/clouds/CloudTextureSet.ts';
import {CloudKernel} from '../../../src/render/features/volume/clouds/CloudKernel.ts';
import {CloudStorageWorkspace} from '../../../src/render/features/volume/clouds/CloudStorageWorkspace.ts';
import {captureCloudParameters} from '../../../src/render/features/volume/clouds/CloudParameters.ts';
import entry from './queryEntry.wgsl';
import analyticEntry from './analyticEntry.wgsl';
import {createScenarios,createBatches} from '../../fixtures/cloudWgslFoundation/scenarios.mjs';
import {loadPayload} from './loadPayload.mjs';

/** Execute actual candidate modules in an isolated Scene Worker Backend with native rAF submissions.
 * @returns {Promise<object>} Native rows,lifecycle,stable-frame counters and actual bind layout descriptors.
 * @throws {Error} Actual native preparation/encoding/readback failure.
 */
async function run(canvas){
 const backend=await WebGPUBackend.create(canvas,{width:8,height:8,clearColor:[0,0,0,1]},{r:0,g:0,b:0,a:1}),device=backend.device,errors=[],counts={textures:0,views:0,groups:0,writes:0,submits:0,canvasBorrows:0},layouts=[];
 const createTexture=device.createTexture.bind(device),createGroup=device.createBindGroup.bind(device),write=device.queue.writeBuffer.bind(device.queue),submit=device.queue.submit.bind(device.queue),layout=backend.createBindGroupLayout;
 device.createTexture=descriptor=>{counts.textures++;const value=createTexture(descriptor),view=value.createView.bind(value);value.createView=descriptor=>{counts.views++;return view(descriptor);};return value;};
 device.createBindGroup=descriptor=>{counts.groups++;return createGroup(descriptor);};device.queue.writeBuffer=(...args)=>{counts.writes++;return write(...args);};device.queue.submit=(...args)=>{counts.submits++;return submit(...args);};
 backend.createBindGroupLayout=function(descriptor){layouts.push({entries:descriptor.entries});return layout.call(this,descriptor);};device.addEventListener('uncapturederror',event=>errors.push(event.error.message));
 const context=canvas.getContext('webgpu'),borrow=context.getCurrentTexture.bind(context),seen=new WeakSet();
 context.getCurrentTexture=()=>{counts.canvasBorrows++;const texture=borrow();if(!seen.has(texture)){seen.add(texture);const view=texture.createView.bind(texture);texture.createView=descriptor=>{counts.views++;return view(descriptor);};}return texture;};
 const input=createScenarios();backend.initializeBufferManager({budgetBytes:input.values.length*4+input.count*13*16,maximumBackings:2});
 const storage=CloudStorageWorkspace.create(backend,{label:'Cloud foundation workspace',inputBytes:input.values.length*4,outputBytes:input.count*13*16}),query=storage.input.resource.resource,output=storage.output.resource.resource,read=device.createBuffer({size:input.count*13*16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ}),payload=await loadPayload();
 device.queue.writeBuffer(query,0,new Float32Array(input.values));let textures,kernel;const results=[];let report;
 try{
  textures=await CloudTextureSet.create(backend,{...payload,shape:{data:payload.shape,width:128,height:128,depth:128},detail:{data:payload.detail,width:32,height:32,depth:32},stbn:{data:payload.stbn,width:128,height:128,depth:64}});payload.weather.close();payload.turbulence.close();
  const discarded=backend.beginFrame();textures.encodeMipmaps(discarded);backend.abortFrame();textures.settlePreparation(false);
  const rejectedSerial=backend.frameSubmissionSerial,queueSubmit=device.queue.submit;let submitRejected=false;
  const mipInspection={encode(encoder){textures.encodeMipmaps(encoder);},endFrame(accepted){textures.settlePreparation(accepted);}};
  backend.setFrameInspection(mipInspection);device.queue.submit=()=>{throw new Error('Injected cloud initial submit failure');};
  try{backend.draw();}catch(error){submitRejected=error.message==='Injected cloud initial submit failure';}finally{device.queue.submit=queueSubmit;backend.clearFrameInspection(mipInspection);}
  const rejectedFrame={submitRejected,serialBefore:rejectedSerial,serialAfter:backend.frameSubmissionSerial,frameActive:backend.frameActive};
  const accepted=backend.beginFrame();textures.encodeMipmaps(accepted);backend.endFrame();textures.settlePreparation(true);
  kernel=await CloudKernel.prepare(backend,textures,captureCloudParameters(createBatches()[0]),{consumerCode:entry,entryPoint:'cloudQueryMain',storage,workgroups:input.count});
  for(const options of createBatches()){
   kernel.configure(captureCloudParameters(options));const encoder=backend.beginFrame();kernel.encode(encoder);encoder.copyBufferToBuffer(output,0,read,0,read.size);backend.endFrame();
   await read.mapAsync(GPUMapMode.READ);results.push({options,values:Array.from(new Float32Array(read.getMappedRange()))});read.unmap();
  }
  const inspection={encode(encoder){textures.encodeMipmaps(encoder);kernel.encode(encoder);},endFrame(accepted){textures.settlePreparation(accepted);}};
  backend.setFrameInspection(inspection);await new Promise(requestAnimationFrame);backend.draw();
  const before={...counts},serialBefore=backend.frameSubmissionSerial;
  for(let i=0;i<32;i++){await new Promise(requestAnimationFrame);backend.draw();}
  const stable={before,after:{...counts},serialBefore,serialAfter:backend.frameSubmissionSerial};
  backend.clearFrameInspection(inspection);
  const beforeCancelled={textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount},controller=new AbortController(),nativePipeline=backend.createComputePipelineAsync;let cancelled=false;
  backend.createComputePipelineAsync=async function(descriptor){const result=await nativePipeline.call(this,descriptor);controller.abort(new Error('Cloud native preparation cancellation'));return result;};
  try{await CloudKernel.prepare(backend,textures,captureCloudParameters(),{consumerCode:entry+'\n// cancellation variant',entryPoint:'cloudQueryMain',storage,workgroups:input.count,signal:controller.signal});}catch(error){cancelled=error===controller.signal.reason;}finally{backend.createComputePipelineAsync=nativePipeline;}
  const afterCancelled={textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount};
  kernel.destroy();kernel=undefined;textures.destroy();textures=undefined;
  const bitmapSource=new ImageData(new Uint8ClampedArray([255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255]),2,2),weather=await createImageBitmap(bitmapSource,{imageOrientation:'flipY',premultiplyAlpha:'none',colorSpaceConversion:'none'}),turbulence=await createImageBitmap(bitmapSource,{imageOrientation:'flipY',premultiplyAlpha:'none',colorSpaceConversion:'none'}),bytes=new Uint8Array(24);
  for(let z=0;z<4;z++)for(let y=0;y<3;y++)for(let x=0;x<2;x++)bytes[x+2*(y+3*z)]=3*(x+3*y+17*z);
  const volume={data:bytes,width:2,height:3,depth:4},small={weather,turbulence,shape:volume,detail:volume,stbn:{data:payload.stbn,width:128,height:128,depth:64}};
  const beforeFailure={textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount},sampler=backend.createSamplerResource;let samplerCalls=0,partialRejected=false;
  backend.createSamplerResource=function(descriptor){if(++samplerCalls===2)throw new Error('Injected second sampler failure');return sampler.call(this,descriptor);};
  try{await CloudTextureSet.create(backend,small);}catch(error){partialRejected=error.message==='Injected second sampler failure';}finally{backend.createSamplerResource=sampler;}
  const afterFailure={textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount};
  textures=await CloudTextureSet.create(backend,small);weather.close();turbulence.close();
  kernel=await CloudKernel.prepare(backend,textures,captureCloudParameters(),{consumerCode:analyticEntry,entryPoint:'cloudAnalyticMain',storage,workgroups:1});
  const encoder=backend.beginFrame();textures.encodeMipmaps(encoder);kernel.encode(encoder);encoder.copyBufferToBuffer(output,0,read,0,64);backend.endFrame();textures.settlePreparation(true);await read.mapAsync(GPUMapMode.READ);const analytic=Array.from(new Float32Array(read.getMappedRange(),0,16));read.unmap();
  // Parent release inside a real encoded frame must defer physical retirement
  // until the original Backend transaction settles;no completion wait is added.
  const finalEncoder=backend.beginFrame();kernel.encode(finalEncoder);kernel.destroy();kernel=undefined;textures.destroy();textures=undefined;backend.endFrame();
  report={results,analytic,stable,rejectedFrame,cancelled,beforeCancelled,afterCancelled,partialRejected,beforeFailure,afterFailure,layouts,errors,adapter:{vendor:device.adapterInfo.vendor,architecture:device.adapterInfo.architecture,description:device.adapterInfo.description},counts,scope:'Transferred-canvas Backend Worker functional fixture;ordinary SceneWorkerRuntime/Viewer cloud integration is not exercised.'};
 }finally{
  if(backend.frameActive)backend.abortFrame();kernel?.destroy();textures?.destroy();read.destroy();storage.destroy();backend.destroy();
 }
 report.final={textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount};return report;
}
self.onmessage=async event=>{try{self.postMessage({result:await run(event.data.canvas)});}catch(error){self.postMessage({error:error.stack??String(error)});}finally{self.close();}};
