import {Cartesian3,Ellipsoid} from '@cesium/core';
import {WebGPUBackend} from '../../../../src/render/gpu/WebGPUBackend.ts';
import {Camera} from '../../../../src/render/scene/Camera.ts';
import AtmosphereConfiguration from '../../../../src/shared/environment/AtmosphereConfiguration.ts';
import {AtmosphereMedium} from '../../../../src/render/features/environment/atmosphere/AtmosphereMedium.ts';
import {CloudAtmosphereInputs} from '../../../../src/render/features/volume/clouds/CloudAtmosphereInputs.ts';
import {CloudTextureSet} from '../../../../src/render/features/volume/clouds/CloudTextureSet.ts';
import {CloudScenePass} from '../../../../src/render/features/volume/clouds/CloudScenePass.ts';
import {CloudTemporalResolve} from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import {captureCloudParameters} from '../../../../src/render/features/volume/clouds/CloudParameters.ts';
import {captureCloudRadianceParameters} from '../../../../src/render/features/volume/clouds/CloudRadianceParameters.ts';
import {loadPayload} from '../../cloudWgslFoundation/loadPayload.mjs';
import {fixture,light,poses,cloudOptions} from '../../../fixtures/cloudTemporal/scenarios.mjs';
import {cases} from '../../../fixtures/cloudTemporal/temporal/cases.mjs';
import {analyse} from '../../../fixtures/cloudTemporal/temporal/analyse.mjs';
import {TemporalSurface} from './TemporalSurface.mjs';
import {TemporalCapture} from './TemporalCapture.mjs';
import {VarianceProbe} from './VarianceProbe.mjs';
import {GeometryProbe} from './GeometryProbe.mjs';
import {ResolveFragmentControls,fragmentControlCases} from './ResolveFragmentControls.mjs';
import {fixtureLedger,cleanupFixture,assertThinCoverage,assertFullyOccluded} from './fixtureAssertions.mjs';
import {createFixtureFailure} from './fixtureResult.mjs';

/** Genuine Worker rAF and the original Backend transaction; never called by offline tools.
 * @param {OffscreenCanvas} canvas Transferred component canvas. @returns {Promise<object>} Existing result/error wire envelope, including partial failure evidence.
 * @throws {Error} Initialization failure before the fixture cleanup boundary; the outer handler reports it unchanged.
 */
async function _run(canvas){
 const b=await WebGPUBackend.create(canvas,{width:16,height:16,clearColor:[0,0,0,1]},{r:0,g:0,b:0,a:1}),counts={textures:0,views:0,groups:0,writes:0,writeBytes:0,submits:0,liveTextures:0,liveBuffers:0},backendBaseline=fixtureLedger(b,counts),medium=new AtmosphereMedium(b),camera=new Camera(16,16),radii=Ellipsoid.WGS84.radii,configuration=new AtmosphereConfiguration(),parameters=captureCloudParameters(cloudOptions),radiance=captureCloudRadianceParameters(),errors=[],shaders=[],results=[],owners=[],resolveFragmentControls=[];
 const d=b.device,native={texture:d.createTexture.bind(d),buffer:d.createBuffer.bind(d),group:d.createBindGroup.bind(d),write:d.queue.writeBuffer.bind(d.queue),submit:d.queue.submit.bind(d.queue),shader:d.createShaderModule.bind(d)};
 d.createTexture=descriptor=>{counts.textures++;counts.liveTextures++;const texture=native.texture(descriptor),create=texture.createView.bind(texture),destroy=texture.destroy.bind(texture);let retired=false;texture.createView=descriptor=>{counts.views++;return create(descriptor);};texture.destroy=()=>{destroy();if(!retired){retired=true;counts.liveTextures--;}};return texture;};
 d.createBuffer=descriptor=>{counts.liveBuffers++;const buffer=native.buffer(descriptor),destroy=buffer.destroy.bind(buffer);let retired=false;buffer.destroy=()=>{destroy();if(!retired){retired=true;counts.liveBuffers--;}};return buffer;};
 d.createBindGroup=descriptor=>{counts.groups++;return native.group(descriptor);};d.queue.writeBuffer=(...args)=>{counts.writes++;counts.writeBytes+=args[2].byteLength;return native.write(...args);};d.queue.submit=commands=>{counts.submits++;return native.submit(commands);};d.createShaderModule=descriptor=>{shaders.push({label:descriptor.label,code:descriptor.code});return native.shader(descriptor);};d.addEventListener('uncapturederror',event=>errors.push(event.error.message));
 let atmosphere,textures,scene,current,currentLight=light,capturing=false,failEncode=false,observerFault=false,report,varianceProbe,boundaryDistance,fragmentControls,primaryFailure,cleanup;
 /** One genuine rAF submits via Backend.draw; no per-frame main-thread RPC. */
 async function _frame(){await new Promise(requestAnimationFrame);b.draw([],camera.frameView);}
 /** Finite preparation commands keep the original Backend submit/inspection contract. */
 async function _prepareFrame(inspection){b.setFrameInspection(inspection);try{await _frame();}finally{b.clearFrameInspection(inspection);}}
 /** Prepare a full replacement while its old owner remains usable. */
 async function _owner(width,height,signal){const surface=await TemporalSurface.create(b,width,height);let temporal,capture,geometry;try{temporal=await CloudTemporalResolve.create(b,scene,{...surface,signal});capture=await TemporalCapture.create(b,scene,surface,temporal,payload.stbn);geometry=await GeometryProbe.create(b,surface,temporal);const owner={surface,temporal,capture,geometry};owners.push(owner);return owner;}catch(error){geometry?.destroy();capture?.destroy();temporal?.destroy();surface.destroy();throw error;}}
 /** Actual camera values feed both raster depth and cloud rays. */
 function _pose(item){const p=poses.find(p=>p.name===item.pose),shift=item.translation??[0,0,0];camera.setProjection(item.orthographic?{kind:'orthographic',width:400,near:1,far:1025}:{kind:'perspective',fov:p.fov??.8,near:1,far:1e8});camera.setView({destination:new Cartesian3(p.position[0]*radii.x/fixture.radius+shift[0],p.position[1]*radii.y/fixture.radius+shift[1],p.position[2]*radii.z/fixture.radius+shift[2]),orientation:{direction:new Cartesian3(...(item.direction??p.direction)),up:new Cartesian3(...p.up)}});}
 /** Native resource state, excluding monotonically increasing acquisition counters. */
 function _state(){return {textures:b.textureCount,buffers:b.bufferCount,registry:b.resources.resourceCount};}
 const effect={surface:undefined,
  beginFrame(encoder,inputs){scene.beginFrame(inputs.view,currentLight);current.temporal.beginFrame(inputs.view);scene.encodeShadows(encoder);},
  encode(encoder,inputs,presentation){current.surface.encode(encoder);if(failEncode){failEncode=false;throw new Error('Injected temporal pre-march encoding failure');}current.temporal.encode(encoder);current.capture.compose(encoder);if(capturing){current.capture.capture(encoder,inputs.view);current.geometry.encode(encoder);}current.surface.show(encoder,presentation);},
  endFrame(){scene.endFrame();current.temporal.settle();if(observerFault){observerFault=false;throw new Error('Injected temporal post-submit observer');}}
 };
 let payload;
 try{
  configuration.update({enabled:true,quality:'standard'});medium.request(configuration.getResolved());await medium.prepare();for(let i=0;i<128&&!medium.scheduler.active;i++)await _prepareFrame({encode(encoder){medium.beginFrame(()=>true);medium.encode(encoder);},endFrame(){medium.endFrame();}});if(!medium.scheduler.active)throw new Error('Atmosphere preparation incomplete');
  atmosphere=await CloudAtmosphereInputs.prepare(b,medium);for(let i=0;i<16;i++)await _prepareFrame({encode(encoder){atmosphere.beginFrame(()=>true);atmosphere.encode(encoder);},endFrame(){atmosphere.endFrame();}});
  payload=await loadPayload();textures=await CloudTextureSet.create(b,{...payload,shape:{data:payload.shape,width:128,height:128,depth:128},detail:{data:payload.detail,width:32,height:32,depth:32},stbn:{data:payload.stbn,width:128,height:128,depth:64}});payload.weather.close();payload.turbulence.close();await _prepareFrame({encode(encoder){textures.encodeMipmaps(encoder);},endFrame(accepted){textures.settlePreparation(accepted);}});
  scene=await CloudScenePass.create({backend:b,textures,atmosphere,ellipsoidRadii:radii,parameters,radiance,shadow:{resolution:32,cascadeCount:3,rangeECMeters:40000,splitLambda:.5}});current=await _owner(16,16);
  varianceProbe=await VarianceProbe.create(b,current.temporal.parameters);await _prepareFrame({encode(encoder){varianceProbe.encode(encoder);},endFrame(){}});const varianceControls=await varianceProbe.read();varianceProbe.destroy();varianceProbe=undefined;
  // Controlled low/history signals still execute the actual complete production fragment.
  // The covered plane is behind the entire cloud shell; accepted RGB=1.5 is distinguishable from current RGB=1.
  fragmentControls=await ResolveFragmentControls.create(b,scene);_pose({pose:'above'});
  for(const control of fragmentControlCases){fragmentControls.surface.configure(camera.frameView,10000,'full');await _prepareFrame({encode(encoder){fragmentControls.encode(encoder,camera.frameView,light,control);},endFrame(){fragmentControls.settle();}});resolveFragmentControls.push(await fragmentControls.read());}
  fragmentControls.destroy();fragmentControls=undefined;b.setFrameEffect(effect);
  for(const item of cases){
   if(item.extent){current=await _owner(...item.extent);camera.resize(...item.extent);}
   _pose(item);if(item.reset)current.temporal.invalidate(item.reset);scene.configure(item.empty?captureCloudParameters({...cloudOptions,coverage:0}):parameters,radiance);currentLight=item.lightScale?Object.freeze({...light,revision:2,illuminanceLux:light.illuminanceLux*item.lightScale}):light;
   let distance=item.distance??200;if(item.boundary!==undefined){const value=new Float32Array([boundaryDistance]),bits=new Uint32Array(value.buffer);bits[0]+=item.boundary;distance=value[0];}
   current.surface.configure(camera.frameView,distance,item.mode);current.capture.prepareSlice();const phase=current.temporal.history.phase,valid=current.temporal.history.valid;capturing=true;try{await _frame();}finally{capturing=false;}
   const output=await current.capture.read(),geometry=await current.geometry.read(),result={name:item.name,width:current.surface.width,height:current.surface.height,phase,historyWasValid:valid,...output,geometry,camera:{positionHigh:[...camera.frameView.positionHigh],positionLow:[...camera.frameView.positionLow],projection:Array.from(camera.frameView.projection),inverseProjection:Array.from(camera.frameView.inverseProjection),inverseView:Array.from(camera.frameView.inverseViewMatrix),convention:camera.frameView.depthConvention},light:currentLight};result.metrics=analyse(result);results.push(result);
   if(item.name==='above-earth-complete-history'){boundaryDistance=geometry.centralShellEyeDistance;if(!valid||geometry.truncated!==0||geometry.complete===0)throw new Error('Ground behind full cloud must allow history');}
   if(item.name==='earth-entering-cloud'&&geometry.truncated===0)throw new Error('Ground inside cloud must be classified truncated');
   if(item.name==='opaque-before-cloud-entry')assertFullyOccluded(result);
   if(item.mode==='thin')result.thinCoverage=assertThinCoverage(result);
   if(item.empty&&result.metrics.nonzero!==0)throw new Error('Empty content retained frozen full cloud');
  }
  if(!results.some(row=>row.metrics.nonzero>0))throw new Error('No real nonzero cloud control');
  // Stable 64 accepted frames exercise both Bayer16 and STBN64; capture/readback stays outside this window.
  _pose({pose:'inside'});current.surface.configure(camera.frameView,200,'none');await _frame();const before={...counts},beforeState=_state(),phase=current.temporal.history.phase;
  for(let i=0;i<64;i++)await _frame();const stable={before,after:{...counts},beforeState,afterState:_state(),phaseBefore:phase,phaseAfter:current.temporal.history.phase,historyBytes:current.temporal.history.byteLength};
  for(const key of ['textures','views','groups'])if(counts[key]!==before[key])throw new Error('Stable native resource growth: '+key);if(current.temporal.history.phase!==phase)throw new Error('STBN64 did not wrap');
  // Accepted serial, rather than observer result, determines the phase and role.
  const observerPhase=current.temporal.history.phase;observerFault=true;let observerFailure;try{await _frame();}catch(error){observerFailure=error.message;}if(!observerFailure||current.temporal.history.phase!==(observerPhase+1)%64)throw new Error('Post-submit observer phase mismatch');
  const discardedPhase=current.temporal.history.phase;failEncode=true;let encodeFailure;try{await _frame();}catch(error){encodeFailure=error.message;}if(!encodeFailure||current.temporal.history.phase!==discardedPhase)throw new Error('Discarded encoding advanced cloud phase');await _frame();
  const preCancel=_state(),controller=new AbortController();controller.abort(new Error('Temporal replacement cancelled'));let cancellation;try{await _owner(7,5,controller.signal);}catch(error){cancellation=error.message;}if(!cancellation||JSON.stringify(preCancel)!==JSON.stringify(_state()))throw new Error('Cancelled replacement leaked resources');
  // A new replacement leaves this old prepared owner runnable until explicit adoption.
  const old=current,replacement=await _owner(7,5);await _frame();current=replacement;camera.resize(7,5);_pose({pose:'inside'});current.surface.configure(camera.frameView,200,'none');await _frame();
  report={status:'executed',cases:results,varianceControls,resolveFragmentControls,stable,observerFailure,encodeFailure,cancellation,oldOwnerStillPrepared:old.temporal.history.valid,errors,shaders,counts,scope:'Private temporal component only; no Viewer/HDR/TAA integration; quality metrics pending review.'};if(errors.length)throw new Error('Native validation errors');
 }catch(error){primaryFailure=error;}
 finally{
  const steps=[{label:'remove effect',release(){b.setFrameEffect(undefined);}},{label:'settle active transaction',release(){if(b.frameActive)b.abortFrame();scene?.endFrame();fragmentControls?.settle();current?.temporal.settle();}},{label:'fragment controls',release(){fragmentControls?.destroy();}},{label:'variance probe',release(){varianceProbe?.destroy();}}];
  for(const [index,owner] of owners.entries())for(const [label,value] of [['geometry',owner.geometry],['capture',owner.capture],['temporal',owner.temporal],['surface',owner.surface]])steps.push({label:'owner '+index+' '+label,release(){value.destroy();}});
  steps.push({label:'cloud Scene',release(){scene?.destroy();}},{label:'cloud textures',release(){textures?.destroy();}},{label:'cloud atmosphere',release(){atmosphere?.destroy();}},{label:'atmosphere medium',release(){medium.destroy();}});
  cleanup=cleanupFixture(b,counts,backendBaseline,steps,primaryFailure);
 }
 if(cleanup.error){return createFixtureFailure(cleanup.error,{cases:results,resolveFragmentControls,errors,shaders,counts,cleanup:cleanup.ledger});}
 report.cleanup=cleanup.ledger;report.final=cleanup.ledger.afterBackendDestroy;return {result:report};
}
/** Transfer only one finite report, then close the genuine Worker. */
self.onmessage=async event=>{try{self.postMessage(await _run(event.data.canvas));}catch(error){self.postMessage(createFixtureFailure(error));}finally{self.close();}};
