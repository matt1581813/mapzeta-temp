// Test-only import injected into the real Scene entry; no second runtime or GPU owner.
import {SceneWorkerRuntime} from '../../../src/render/runtime/SceneWorkerRuntime.ts';
import {WebGPUBackend} from '../../../src/render/gpu/WebGPUBackend.ts';
import {FramePipeline} from '../../../src/render/pipeline/FramePipeline.ts';
import {ResourceClient} from '../../../src/render/resources/ResourceClient.ts';
import {GpuTimestampCapture} from '../shared/GpuTimestampCapture.ts';
import config from '../../../tools/cloudPassAblation/config.json';
import {snapshotAdapter} from '../cloudGpuCost/snapshotAdapter.mjs';
import {variant} from 'cloud-ablation-variant';

const native={render:GPUCommandEncoder.prototype.beginRenderPass,compute:GPUCommandEncoder.prototype.beginComputePass,renderEnd:GPURenderPassEncoder.prototype.end,computeEnd:GPUComputePassEncoder.prototype.end,encoder:GPUDevice.prototype.createCommandEncoder,submit:GPUQueue.prototype.submit,current:GPUCanvasContext.prototype.getCurrentTexture,done:GPUQueue.prototype.onSubmittedWorkDone,renderFrame:FramePipeline.prototype.render,create:WebGPUBackend.create,handle:SceneWorkerRuntime.prototype.handleMessage,image:ResourceClient.prototype.image,fetch:ResourceClient.prototype.fetch};
const columns=['rafTimestamp','cpuRenderWallMs','serialBefore','serialAfter','renderPasses','computePasses','encoders','submits','canvasBorrows','queueCompletionCalls','epochMs'];
const rows=new Float64Array((config.frames+config.warmupFrames)*columns.length),renderDescriptors=[],computeDescriptors=[],errors=[],requests=[];
const shaderRecords=[],shaderDigests=[],pipelineRecords=[],moduleRecords=new WeakMap();
const createModule=GPUDevice.prototype.createShaderModule,createPipeline=GPUDevice.prototype.createRenderPipelineAsync;
/** Record exact native module bytes once at cold creation; no hashing enters a frame. */
GPUDevice.prototype.createShaderModule=function(descriptor){const module=createModule.call(this,descriptor),record={label:descriptor.label??null,bytes:new TextEncoder().encode(descriptor.code).length,sha256:null};shaderRecords.push(record);moduleRecords.set(module,record);shaderDigests.push(_digestModule(descriptor.code,record));return module;};
/** Link the actual cloud fragment entry to its native module at pipeline creation. */
GPUDevice.prototype.createRenderPipelineAsync=async function(descriptor){const pipeline=await createPipeline.call(this,descriptor);pipelineRecords.push({fragmentEntry:descriptor.fragment?.entryPoint??null,fragmentModule:moduleRecords.get(descriptor.fragment?.module)??null});return pipeline;};
/** @private Hash a cold native module with WebCrypto and project its detached evidence. */
async function _digestModule(code,record){const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(code));record.sha256=Array.from(new Uint8Array(digest),value=>value.toString(16).padStart(2,'0')).join('');}
for(let i=0;i<config.maximumPassesPerFrame;i++){renderDescriptors.push({colorAttachments:[]});computeDescriptors.push({});}
let runtime,backend,capture,port,armed=false,observing=false,active=false,frame=0,resolveWindow,rejectWindow,openEncoder,openToken;
let renderPasses=0,computePasses=0,encoders=0,submits=0,borrows=0,waits=0;

/** Capture the existing runtime identity at its ordinary message boundary. */
SceneWorkerRuntime.prototype.handleMessage=async function(value){runtime=this;return await native.handle.call(this,value);};
/** Keep the five cloud requests on the real Resource path and record their options at cold admission. */
ResourceClient.prototype.image=function(options){if(options.url.includes('/clouds/'))requests.push({kind:'image',url:options.url,flipY:options.flipY,premultiplyAlpha:options.premultiplyAlpha,skipColorSpaceConversion:options.skipColorSpaceConversion});return native.image.call(this,options);};
/** Record actual binary cloud fetches without changing their producer or returned bytes. */
ResourceClient.prototype.fetch=function(options){if(options.url.includes('/clouds/'))requests.push({kind:'fetch',url:options.url,responseType:options.responseType});return native.fetch.call(this,options);};
/** Request the hardware feature once during the real cold device creation, preserving required features. */
WebGPUBackend.create=async function(...args){
 const request=GPUAdapter.prototype.requestDevice;
 /** Hardware feature absence is a real blocker, never a CPU duration fallback. */
 GPUAdapter.prototype.requestDevice=function(descriptor){if(!this.features.has('timestamp-query'))throw new Error('Hardware timestamp-query unavailable');const features=new Set(descriptor?.requiredFeatures??[]);features.add('timestamp-query');return request.call(this,{...descriptor,requiredFeatures:[...features]});};
 try{backend=await native.create.apply(this,args);}finally{GPUAdapter.prototype.requestDevice=request;}
 capture=new GpuTimestampCapture(backend.device,{enabled:true,adapterSupported:true});
 /** Reject this finite measurement on an actual uncaptured GPU error. */
 backend.device.addEventListener('uncapturederror',event=>{errors.push(event.error.message);_abort(new Error(event.error.message));});
 const destroy=backend.destroy;
 /** Observe normal retirement and release diagnostic query ownership without adding a queue wait. */
 backend.destroy=function(){capture.destroy();destroy.call(this);port?.postMessage({id:'final',result:{resources:{textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount},requests:runtime._resources.diagnostics.pending,capture:capture.state,errors:[...errors]}});};
 return backend;
};
/** Attach a preallocated timestamp dictionary to the original render pass, preserving all descriptor fields. */
GPUCommandEncoder.prototype.beginRenderPass=function(descriptor){
 if(observing)renderPasses++;
 if(!active)return native.render.call(this,descriptor);
 const token=capture.beginPass('render',descriptor.label??null);if(token===undefined)throw new Error('Cloud GPU render pass capacity overflow');
 const copy=renderDescriptors[renderPasses+computePasses-1];openEncoder=this;openToken=token;
 copy.label=descriptor.label;copy.colorAttachments=descriptor.colorAttachments;copy.depthStencilAttachment=descriptor.depthStencilAttachment;copy.occlusionQuerySet=descriptor.occlusionQuerySet;copy.maxDrawCount=descriptor.maxDrawCount;copy.timestampWrites=token.timestampWrites;
 return native.render.call(this,copy);
};
/** End the actual render pass, then resolve/copy that pair on its same encoder. */
GPURenderPassEncoder.prototype.end=function(){native.renderEnd.call(this);if(active){capture.endPass(openEncoder,openToken);openEncoder=undefined;openToken=undefined;}};
/** Include original BSM and other compute passes; no marker or replacement work is added. */
GPUCommandEncoder.prototype.beginComputePass=function(descriptor){
 if(observing)computePasses++;
 if(!active)return native.compute.call(this,descriptor);
 const token=capture.beginPass('compute',descriptor?.label??null);if(token===undefined)throw new Error('Cloud GPU compute pass capacity overflow');
 const copy=computeDescriptors[renderPasses+computePasses-1];openEncoder=this;openToken=token;copy.label=descriptor?.label;copy.timestampWrites=token.timestampWrites;
 return native.compute.call(this,copy);
};
/** Resolve only after the native compute pass has closed, using the original encoder. */
GPUComputePassEncoder.prototype.end=function(){native.computeEnd.call(this);if(active){capture.endPass(openEncoder,openToken);openEncoder=undefined;openToken=undefined;}};
/** Count all encoders opened inside each real Scene render; boundary readback is outside observing. */
GPUDevice.prototype.createCommandEncoder=function(descriptor){if(observing)encoders++;return native.encoder.call(this,descriptor);};
/** Count actual Scene submissions without waiting for their GPU completion. */
GPUQueue.prototype.submit=function(commands){native.submit.call(this,commands);if(observing)submits++;};
/** Count the actual borrowed compositor texture for each original frame. */
GPUCanvasContext.prototype.getCurrentTexture=function(){if(observing)borrows++;return native.current.call(this);};
/** Detect any original completion request without introducing one. */
GPUQueue.prototype.onSubmittedWorkDone=function(){if(observing)waits++;return native.done.call(this);};
/** Observe the original static Scene pipeline without changing camera or work. */
FramePipeline.prototype.render=function(timestamp){
 if(!armed){native.renderFrame.call(this,timestamp);return;}
 renderPasses=computePasses=encoders=submits=borrows=waits=0;observing=true;active=frame>=config.warmupFrames;
 const before=backend.frameSubmissionSerial,start=performance.now(),offset=frame*columns.length;if(active)capture.beginFrame(before+1);
 try{
  native.renderFrame.call(this,timestamp);const wall=performance.now()-start,after=backend.frameSubmissionSerial;if(active)capture.endFrame();
  rows[offset]=timestamp;rows[offset+1]=wall;rows[offset+2]=before;rows[offset+3]=after;rows[offset+4]=renderPasses;rows[offset+5]=computePasses;rows[offset+6]=encoders;rows[offset+7]=submits;rows[offset+8]=borrows;rows[offset+9]=waits;rows[offset+10]=performance.timeOrigin+start;
  frame++;if(frame===config.frames+config.warmupFrames){armed=false;resolveWindow();resolveWindow=undefined;rejectWindow=undefined;}
 }catch(error){_abort(error);throw error;}finally{observing=false;active=false;}
};
/** @private Reject a reachable failed render/GPU transaction; no failed row can become a zero-duration success. */
function _abort(error){if(!armed)return;if(active)capture.abortFrame();armed=false;active=false;observing=false;rejectWindow?.(error);resolveWindow=undefined;rejectWindow=undefined;}
/** @private Snapshot retained Scene state only at explicit boundaries, never in a measured frame. */
function _state(){const environment=runtime?._environment,record=environment?._current,pass=record?.clouds?.pass,camera=runtime?._scene?.camera;return {variant,shaderRecords:[...shaderRecords],pipelineRecords:[...pipelineRecords],captureState:capture?.state,epochMs:performance.timeOrigin+performance.now(),serial:backend?.frameSubmissionSerial,extent:backend===undefined?undefined:[backend.width,backend.height],capabilities:capture?.capabilities,adapter:backend===undefined?undefined:snapshotAdapter(backend.adapterInfo),environment:environment?.snapshot(),hdr:environment?.hdrSnapshot(),cloud:pass===undefined?undefined:{statistics:{...pass.statistics},dirtyMask:pass._dirtyMask,validMask:pass._validMask,shadow:{...pass.shadowCoordinates.configuration},density:Array.from(record.cloudParameters.packed),radiance:Array.from(pass._radiance.packed),skyRows:record.clouds.inputs.acceptedRows},pose:camera===undefined?undefined:{position:{x:camera.positionWC.x,y:camera.positionWC.y,z:camera.positionWC.z},direction:{x:camera.directionWC.x,y:camera.directionWC.y,z:camera.directionWC.z},up:{x:camera.upWC.x,y:camera.upWC.y,z:camera.upWC.z}},resources:backend===undefined?undefined:{textures:backend.textureCount,buffers:backend.bufferCount,registry:backend.resources.resourceCount},requests:[...requests],errors:[...errors]};}
/** @private Measure the frozen 32+96 real frames and read queries once after the window ends. */
async function _measure(name){if(armed)throw new Error('Cloud GPU window already armed');await Promise.all(shaderDigests);frame=0;rows.fill(0);capture.beginCapture({maximumPassesPerFrame:config.maximumPassesPerFrame,maximumCaptureFrames:config.frames});const before=_state(),completion=new Promise((resolve,reject)=>{resolveWindow=resolve;rejectWindow=reject;});armed=true;await completion;const after=_state(),readbackStart=performance.timeOrigin+performance.now(),gpu=await capture.endCapture(),readbackEnd=performance.timeOrigin+performance.now();return {variant,name,before,after,columns,rows:Array.from(rows),warmupFrames:config.warmupFrames,frames:config.frames,gpu,readback:{startEpochMs:readbackStart,endEpochMs:readbackEnd,outsideMeasurement:true,encoderCount:1,submitCount:gpu.boundaryCopyCount,mapCount:gpu.mapCount,queueCompletionCalls:0}};}
/** @private Dispatch only frozen test commands at the one-time MessagePort boundary. */
async function _command(action){switch(action){case 'state':await Promise.all(shaderDigests);return _state();case 'belowStatic':case 'aboveStatic':return await _measure(action);default:throw new Error('Unknown cloud GPU action: '+action);}}
/** Connect a single diagnostic port while retaining the unchanged product runtime listener. */
self.addEventListener('message',event=>{if(event.data?.type!=='connectCloudPassAblation')return;event.stopImmediatePropagation();port=event.data.port;port.onmessage=event=>{void _reply(event.data);};port.start();});
/** @private Return actual command or serialization failure at the existing MessagePort boundary.
 * The first run proved native GPUAdapterInfo is noncloneable; catching postMessage here prevents another suspended request.
 * @param {{id:number,action:string}} request Admitted finite diagnostic request.
 * @returns {Promise<void>} Sends exactly one successful record or plain error response.
 */
async function _reply(request){try{const result=await _command(request.action);port.postMessage({id:request.id,result});}catch(error){port.postMessage({id:request.id,error:error.stack??String(error)});}}
