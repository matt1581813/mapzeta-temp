// Original observers and original default runtime are loaded from SHA-retained actual test/product bytes.
import runtime,{configureHdrPerformance,getHdrPerformanceSnapshot,waitForHdrPerformanceReady,beginRandomMotionMeasurement,waitRandomMotionMeasurement,captureRandomMotionGap,exportRandomMotionMeasurement} from '/legacyFixture/installedRandomMotionPerformanceProbe.js';
import {readPublishedImageryCoverage} from './readPublishedImageryCoverage.mjs';
let originalHundred=false;
import {beginHdrPerformancePhase,stopHdrPerformancePhase,exportHdrPerformancePhase} from '/legacyFixture/installedHdrPerformanceProbe.js';

const backend=runtime._scene._renderContext.renderBackend,shaderSystem=runtime.webgpuShaderSystem,registry=shaderSystem.resourceRegistry;
const capacity=262144,names=Object.freeze(['texture','textureView','bindGroup','buffer','commandEncoder','renderPassEncoder','computePassEncoder','commandBuffer','submit','explicitTextureDestroy','writeBuffer','presentationTextureBorrow','explicitBufferDestroy']);
const counts=new Float64Array(names.length),previous=new Float64Array(names.length),baseline=new Float64Array(names.length),ended=new Float64Array(names.length),objects=new Float64Array(capacity*names.length);
let active=false,kind,edges,objectFrames=0,overflow=false,serialBefore=0,serialAfter=0;
const texture=GPUDevice.prototype.createTexture,view=GPUTexture.prototype.createView,group=GPUDevice.prototype.createBindGroup,buffer=GPUDevice.prototype.createBuffer,encoder=GPUDevice.prototype.createCommandEncoder,render=GPUCommandEncoder.prototype.beginRenderPass,compute=GPUCommandEncoder.prototype.beginComputePass,finish=GPUCommandEncoder.prototype.finish,submit=GPUQueue.prototype.submit,destroyTexture=GPUTexture.prototype.destroy,write=GPUQueue.prototype.writeBuffer,borrow=GPUCanvasContext.prototype.getCurrentTexture,destroyBuffer=GPUBuffer.prototype.destroy;
/** Count actual native factories without retaining descriptors or resources. */
GPUDevice.prototype.createTexture=function(descriptor){counts[0]++;return texture.call(this,descriptor);};
/** Count only explicit application view calls;Dawn internal views are not included. */
GPUTexture.prototype.createView=function(descriptor){counts[1]++;return view.call(this,descriptor);};
/** Preserve the original native binding creation and prior observer. */
GPUDevice.prototype.createBindGroup=function(descriptor){counts[2]++;return group.call(this,descriptor);};
/** Observe native buffer allocation only. */
GPUDevice.prototype.createBuffer=function(descriptor){counts[3]++;return buffer.call(this,descriptor);};
/** Observe necessary one-shot command encoders without pooling them. */
GPUDevice.prototype.createCommandEncoder=function(descriptor){counts[4]++;return encoder.call(this,descriptor);};
/** Observe actual render passes on their existing encoders. */
GPUCommandEncoder.prototype.beginRenderPass=function(descriptor){counts[5]++;return render.call(this,descriptor);};
/** Observe actual compute passes on their existing encoders. */
GPUCommandEncoder.prototype.beginComputePass=function(descriptor){counts[6]++;return compute.call(this,descriptor);};
/** Count real command buffers returned by the original finish. */
GPUCommandEncoder.prototype.finish=function(descriptor){counts[7]++;return finish.call(this,descriptor);};
/** Preserve original Scene/helper submit classification in the archived observers. */
GPUQueue.prototype.submit=function(commands){const result=submit.call(this,commands);counts[8]++;return result;};
/** Explicit destroy calls are not wire unregister or final native destruction counts. */
GPUTexture.prototype.destroy=function(){counts[9]++;return destroyTexture.call(this);};
/** Preserve each real upload without copying its source data. */
GPUQueue.prototype.writeBuffer=function(target,offset,data,dataOffset,size){counts[10]++;return write.call(this,target,offset,data,dataOffset,size);};
/** Observe the browser's actual current presentation lease. */
GPUCanvasContext.prototype.getCurrentTexture=function(){counts[11]++;return borrow.call(this);};
/** Observe explicit buffer retirement only. */
GPUBuffer.prototype.destroy=function(){counts[12]++;return destroyBuffer.call(this);};

const execute=runtime._executeFrame;
/** Append fixed counter deltas only after a genuinely accepted Scene submission;no frame is driven here. */
runtime._executeFrame=function(sequence,timestamp){
  if(!active)return execute.call(this,sequence,timestamp);
  const serial=backend.frameSubmissionSerial;
  try{return execute.call(this,sequence,timestamp);}finally{if(backend.frameSubmissionSerial!==serial){if(objectFrames<capacity){const offset=objectFrames*names.length;for(let index=0;index<names.length;index++){objects[offset+index]=counts[index]-previous[index];previous[index]=counts[index];}objectFrames++;}else overflow=true;}}
};

const destroy=runtime._destroy;
/** Observe the original completed teardown before its normal destroyed packet can terminate the Worker. */
runtime._destroy=function(){
  const post=this._post;
  /** This observer exists only during destruction,never on ordinary frame publications. */
  this._post=function(type,payload,transfer){if(type==='runtime.destroyed')globalThis.postMessage({__optimizedFinal:true,state:{registry:registry.resourceCount,backendReady:backend.ready,shaderSystemDestroyed:shaderSystem.isDestroyed(),runtimeState:this._state,serial:backend.frameSubmissionSerial}});return post.call(this,type,payload,transfer);};
  try{return destroy.call(this);}finally{this._post=post;}
};

/** Configure the unchanged original long observer before measured frames.
 * Modification:Codex,2026-11-01;apply original100 sunBloom=false once in its actual Scene owner because the main fixture startup mirror retains the default.
 * @param {object} fixture Original durationMs600000/randomSeed/camera fields and diagnostic:false.
 * @returns {object} Original device/plan facts and explicit numeric observer storage.
 * @throws {Error} Original observer configuration failure.
 */
export function configure(fixture){originalHundred=fixture.scenario==='original-hundred';const scene=runtime._scene,Color=scene.globe.baseColor.constructor;scene.backgroundColor=new Color(0,0,0,1);scene.globe.baseColor=new Color(0,0,.5,1);scene.screenSpaceCameraController.enableInputs=false;scene.camera.frustum.fov=Math.PI/3;scene.camera.frustum.near=1;scene.camera.frustum.far=5e8;const sunBloomBefore=scene.sunBloom;if(originalHundred)scene.sunBloom=false;const result=configureHdrPerformance(fixture);return {...result,originalSetup:{sunBloomBefore,sunBloomAfter:scene.sunBloom},observerNumericBytes:result.numericBufferBytes+65536*3*8+objects.byteLength+counts.byteLength+previous.byteLength+baseline.byteLength+ended.byteLength};}
/** Preserve the original strict fully-published20-layer readiness contract. @param {object} options timeoutMs/mode. @returns {Promise<object>} Actual original readiness. @throws {Error} Original nonconvergence or rendering error. */
export function ready(options){if(originalHundred)return _readyHundred(options);return waitForHdrPerformanceReady(options);}

/** Wait for exact current association/publication coverage on the original100-layer scene.
 * @private
 * @param {{timeoutMs:number,mode:string}} options Finite cold readiness deadline and expected applied HDR mode.
 * @returns {Promise<object>} Original snapshot plus exact per-tile identity coverage and the unmodified legacy count-ready result.
 * @throws {Error} Original rendering errors or failure to converge across three distinct accepted serials.
 */
async function _readyHundred(options){
  const scene=runtime._scene,layers=[];
  for(let index=0;index<scene.globe.imageryLayers.length;index++)layers.push(scene.globe.imageryLayers.get(index));
  const deadline=performance.now()+options.timeoutMs;let stable=0,lastSerial=-1,snapshot;
  while(performance.now()<deadline){
    snapshot=getHdrPerformanceSnapshot();
    if(snapshot.errors.length)throw new Error(snapshot.errors.join('\n'));
    const context=scene._renderContext,environment=context._naturalEnvironment,bodies=environment?._celestial;
    const publication=readPublishedImageryCoverage(scene.globe._surface._tilesToRender,layers);
    snapshot.legacyCountReady=snapshot.ready;snapshot.publication=publication;
    // Preserve every original producer/contract condition;replace only the invalid one-image-per-layer assumption.
    snapshot.ready=scene.globe.tilesLoaded&&snapshot.coverage.complete&&publication.complete&&context._drawContractTransition.isSettled&&!environment?._pending&&!environment?._atmosphere?.status.pending&&(!bodies?.sunVisible||bodies._sun?.ready)&&(!bodies?.moonVisible||(bodies._moon?.ready&&!bodies._moonPending));
    if(snapshot.serial!==lastSerial){stable=snapshot.ready&&snapshot.status.state==='applied'&&snapshot.status.activePipeline===options.mode?stable+1:0;lastSerial=snapshot.serial;}
    if(stable>=3)return snapshot;
    await new Promise(done=>setTimeout(done,100));
  }
  throw new Error('Original100 exact publication readiness timeout: '+JSON.stringify(snapshot));
}
/** Inspect actual original prepared state outside measured frames.
 * Modification: Codex,2026-11-01;retain actual root-terrain and Worker-canvas state to diagnose failed convergence without altering rendering.
 * @returns {object} Scene/camera/layer/light/format facts,native ownership,and runtime/root-tile states.
 * @throws {Error} Actual retired-owner access.
 */
export function inspect(){
  const scene=runtime._scene,camera=scene.camera,position=camera.positionWC,direction=camera.directionWC,up=camera.upWC,frustum=camera.frustum,alpha=[],sources=[];let shown=0;
  for(let index=0;index<scene.globe.imageryLayers.length;index++){const layer=scene.globe.imageryLayers.get(index),provider=layer.imageryProvider;alpha.push(layer.alpha);sources.push({url:provider.url,maximumLevel:provider.maximumLevel,levelZeroX:provider.tilingScheme.getNumberOfXTilesAtLevel(0),levelZeroY:provider.tilingScheme.getNumberOfYTilesAtLevel(0),north:provider.tilingScheme.rectangle.north});if(layer.show)shown++;}
  return {original:getHdrPerformanceSnapshot(),contractSettled:scene._renderContext._drawContractTransition.isSettled,shown,alpha,sources,sunVisible:scene.sun?.show===true,moonVisible:scene.moon?.show===true,sunBloom:scene.sunBloom,camera:{position:[position.x,position.y,position.z],direction:[direction.x,direction.y,direction.z],up:[up.x,up.y,up.z],fov:frustum.fov,fovy:frustum.fovy,near:frustum.near,far:frustum.far,aspectRatio:frustum.aspectRatio},globe:{show:scene.globe.show,enableLighting:scene.globe.enableLighting,baseColor:scene.globe.baseColor,tilesLoaded:scene.globe.tilesLoaded,roots:scene.globe._surface._levelZeroTiles?.map(tile=>({x:tile.x,y:tile.y,level:tile.level,state:tile.state,renderable:tile.renderable}))},runtime:{state:runtime._state,canRender:runtime._canRender,canvas:{width:runtime._canvas.width,height:runtime._canvas.height}},atmosphere:scene.atmosphere.configuration,naturalLighting:scene.naturalLighting,antiAliasing:scene.antiAliasingConfiguration,clock:{dayNumber:scene.frameState.time.dayNumber,secondsOfDay:scene.frameState.time.secondsOfDay},registry:registry.resourceCount,backendReady:backend.ready};
}
/** Arm private fixed storage once per observation. @private @param {string} label Phase name. @returns {void} Resets indices/counter baselines. */
function _start(label){kind=label;objectFrames=0;overflow=false;baseline.set(counts);previous.set(counts);serialBefore=backend.frameSubmissionSerial;active=true;}
/** Measure a bounded original stationary window;the stop timer never creates a frame.
 * @param {number} durationMs Declared window length.
 * @returns {Promise<object>} Exact original start/stop clocks;raw export is a separate boundary.
 * @throws {Error} Original observer failure.
 */
export async function stationary(durationMs){_start('stationary');beginHdrPerformancePhase('stationary');await new Promise(done=>setTimeout(done,durationMs));edges=stopHdrPerformancePhase();active=false;serialAfter=backend.frameSubmissionSerial;ended.set(counts);performance.mark('gcTrace:stationary:start',{startTime:edges.startedAt});performance.mark('gcTrace:stationary:end',{startTime:edges.stoppedAt});return edges;}
/** Measure the original fixed600s trajectory,or its explicitly named short functional prefix.
 * @param {number} durationMs 600000 for acceptance,or bounded functional prefix only.
 * @returns {Promise<object>} Original observed edges;does not stop rendering or export raw arrays.
 * @throws {Error} Original setup/measurement failure.
 */
export async function moving(durationMs){_start('moving');if(durationMs===600000){beginRandomMotionMeasurement();edges=await waitRandomMotionMeasurement();}else edges=await captureRandomMotionGap({maximumMs:durationMs,thresholdMs:Infinity});active=false;serialAfter=backend.frameSubmissionSerial;ended.set(counts);performance.mark('gcTrace:moving:start',{startTime:edges.startedAt});performance.mark('gcTrace:moving:end',{startTime:edges.stoppedAt});return edges;}
/** Export only stopped arrays,keeping original raw observations for independent assertion/clock checks.
 * @returns {Promise<object>} Phase/edges,unchanged original raw result,per-frame native counters and complete numeric storage facts.
 * @throws {Error} Original export failure.
 */
export async function exportStopped(){const original=kind==='moving'?exportRandomMotionMeasurement():await exportHdrPerformancePhase();return {kind,edges,original,serialBefore,serialAfter,objectFrames,objectOverflow:overflow,names,objects:Array.from(objects.subarray(0,objectFrames*names.length)),counts:Array.from(ended,(value,index)=>value-baseline[index])};}

performance.mark('optimizedCesium.scene.identity');
