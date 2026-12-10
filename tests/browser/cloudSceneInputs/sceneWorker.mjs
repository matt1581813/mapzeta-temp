import {Cartesian3,Ellipsoid} from '@cesium/core';
import {WebGPUBackend} from '../../../src/render/gpu/WebGPUBackend.ts';
import {Camera} from '../../../src/render/scene/Camera.ts';
import {CloudFrameCoordinates} from '../../../src/render/features/volume/clouds/CloudFrameCoordinates.ts';
import {CloudAtmosphereInputs} from '../../../src/render/features/volume/clouds/CloudAtmosphereInputs.ts';
import {CloudTextureSet} from '../../../src/render/features/volume/clouds/CloudTextureSet.ts';
import {CloudKernel} from '../../../src/render/features/volume/clouds/CloudKernel.ts';
import {CloudStorageWorkspace} from '../../../src/render/features/volume/clouds/CloudStorageWorkspace.ts';
import {captureCloudParameters} from '../../../src/render/features/volume/clouds/CloudParameters.ts';
import AtmosphereConfiguration from '../../../src/shared/environment/AtmosphereConfiguration.ts';
import {AtmosphereMedium} from '../../../src/render/features/environment/atmosphere/AtmosphereMedium.ts';
import {loadPayload} from '../cloudWgslFoundation/loadPayload.mjs';
import {worldCases,skyPoints,airPoints,zeroMediumParameters,planetControls} from '../../fixtures/cloudSceneInputs/scenarios.mjs';
import {QueryKernel} from './QueryKernel.mjs';
import entry from './worldEntry.wgsl';
import planetEntry from './planetEntry.wgsl';

function half(word){const s=word&32768?-1:1,e=(word>>10)&31,f=word&1023;return e===0?s*2**-14*f/1024:e===31?f?NaN:s*Infinity:s*2**(e-15)*(1+f/1024);}
async function run(canvas){
 const b=await WebGPUBackend.create(canvas,{width:8,height:8,clearColor:[0,0,0,1]},{r:0,g:0,b:0,a:1}),d=b.device,errors=[],shaders=[],counts={textures:0,views:0,groups:0,writes:0,submits:0,borrows:0,compute:0},readers=[];
 const ct=d.createTexture.bind(d),cg=d.createBindGroup.bind(d),wb=d.queue.writeBuffer.bind(d.queue),submit=d.queue.submit.bind(d.queue),cv=b.createTextureView.bind(b),ce=d.createCommandEncoder.bind(d),context=canvas.getContext('webgpu'),borrow=context.getCurrentTexture.bind(context);
 const seen=new WeakSet(),observeViews=texture=>{if(!seen.has(texture)){seen.add(texture);const create=texture.createView.bind(texture);texture.createView=x=>{counts.views++;return create(x);};}return texture;};
 d.createTexture=x=>{counts.textures++;return observeViews(ct(x));};b.createTextureView=(...args)=>cv(...args);d.createBindGroup=x=>{counts.groups++;return cg(x);};d.queue.writeBuffer=(...x)=>{counts.writes++;return wb(...x);};d.queue.submit=x=>{counts.submits++;return submit(x);};context.getCurrentTexture=()=>{counts.borrows++;return observeViews(borrow());};d.createCommandEncoder=x=>{const value=ce(x),begin=value.beginComputePass.bind(value);value.beginComputePass=x=>{counts.compute++;return begin(x);};return value;};const shader=d.createShaderModule.bind(d);d.createShaderModule=descriptor=>{shaders.push({label:descriptor.label,code:descriptor.code});return shader(descriptor);};d.addEventListener('uncapturederror',e=>errors.push(e.error.message));
 const medium=new AtmosphereMedium(b),configuration=new AtmosphereConfiguration();configuration.update({enabled:true,quality:'standard'});medium.request(configuration.getResolved());await medium.prepare();
 let inputs,textures,world,original,air,zeroInputs,zeroAir,report;const owned=()=>({textures:b.textureCount,buffers:b.bufferCount,registry:b.resources.resourceCount});
 const frame=async inspection=>{b.setFrameInspection(inspection);try{await new Promise(requestAnimationFrame);b.draw();}finally{b.clearFrameInspection(inspection);}};
 b.initializeBufferManager({budgetBytes:20480,maximumBackings:2});const storage=CloudStorageWorkspace.create(b,{label:'Cloud Scene queries',inputBytes:4096,outputBytes:16384});
 const query=storage.input.resource.resource,output=storage.output.resource.resource,read=d.createBuffer({size:16384,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});readers.push(read);
 async function readOutput(count,encode){const encoder=b.beginFrame();encode(encoder);encoder.copyBufferToBuffer(output,0,read,0,count*4);b.endFrame();await read.mapAsync(GPUMapMode.READ);const values=Array.from(new Float32Array(read.getMappedRange(),0,count));read.unmap();return values;}
 async function readTexture(texture,width,height){const stride=Math.ceil(width*8/256)*256,r=d.createBuffer({size:stride*height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const enc=b.beginFrame();enc.copyTextureToBuffer({texture},{buffer:r,bytesPerRow:stride},{width,height});b.endFrame();await r.mapAsync(GPUMapMode.READ);const words=new Uint16Array(r.getMappedRange()),values=[];for(let y=0;y<height;y++)for(let x=0;x<width;x++)for(let c=0;c<4;c++)values.push(half(words[y*stride/2+x*4+c]));r.unmap();return {width,height,values};}finally{r.destroy();}}
 try{
  const mi={encode(encoder){medium.beginFrame(()=>true);medium.encode(encoder);},endFrame(){medium.endFrame();}};
  for(let i=0;i<128&&!medium.scheduler.active;i++)await frame(mi);if(!medium.scheduler.active)throw new Error('Real atmosphere did not complete.');
  inputs=await CloudAtmosphereInputs.prepare(b,medium);const sourceGeneration=inputs.lease.generation;
  const si={encode(encoder){inputs.beginFrame(()=>true);inputs.encode(encoder);},endFrame(){inputs.endFrame();}};
  const beforeDenied={...counts};let denyCalls=0;await frame({encode(encoder){inputs.beginFrame(()=>{denyCalls++;return false;});inputs.encode(encoder);},endFrame(){inputs.endFrame();}});const denied={calls:denyCalls,rows:inputs.acceptedRows,unpublished:inputs.current===undefined,compute:counts.compute-beforeDenied.compute,writes:counts.writes-beforeDenied.writes};
  const serial=b.frameSubmissionSerial;d.queue.submit=()=>{throw new Error('Injected sky before-submit failure');};let rejected=false;try{await frame(si);}catch(e){rejected=e.message==='Injected sky before-submit failure';}finally{d.queue.submit=x=>{counts.submits++;return submit(x);};}
  const rejection={rejected,rows:inputs.acceptedRows,unpublished:inputs.current===undefined,serialBefore:serial,serialAfter:b.frameSubmissionSerial};
  for(let i=0;i<15;i++)await frame(si);const partial={rows:inputs.acceptedRows,unpublished:inputs.current===undefined};await frame(si);if(!inputs.current)throw new Error('Sky did not publish after accepted final row.');
  const lut={parameters:inputs.lease.resolved.km,transmittance:await readTexture(inputs.lease.transmittance.texture,inputs.lease.transmittance.width,inputs.lease.transmittance.height),multipleScattering:await readTexture(inputs.lease.multipleScattering.texture,inputs.lease.multipleScattering.width,inputs.lease.multipleScattering.height),sky:await readTexture(inputs.skyTexture,32,16)};
  const camera=new Camera(8,8),coordinates=new CloudFrameCoordinates(),parameters=captureCloudParameters({coverage:1,bottomRadius:lut.parameters.bottomRadius*1000});coordinates.configure(Ellipsoid.WGS84.radii,lut.parameters.bottomRadius*1000,parameters);coordinates.update(camera.frameView);
  const payload=await loadPayload();textures=await CloudTextureSet.create(b,{...payload,shape:{data:payload.shape,width:128,height:128,depth:128},detail:{data:payload.detail,width:32,height:32,depth:32},stbn:{data:payload.stbn,width:128,height:128,depth:64}});payload.weather.close();payload.turbulence.close();await frame({encode(encoder){textures.encodeMipmaps(encoder);},endFrame(accepted){textures.settlePreparation(accepted);}});
  world=await CloudKernel.prepare(b,textures,parameters,{consumerCode:entry,entryPoint:'cloudWorldMain',storage,workgroups:2,coordinates});
  const worlds=[];
  for(const item of worldCases(lut.parameters.bottomRadius*1000)){
   d.queue.writeBuffer(query,0,new Float32Array(item.values));const results=[];
   const geoCamera=item.n.map((v,i)=>v*(lut.parameters.bottomRadius*1000+35786000)*[Ellipsoid.WGS84.radii.x,Ellipsoid.WGS84.radii.y,Ellipsoid.WGS84.radii.z][i]/(lut.parameters.bottomRadius*1000));
   for(const position of [...item.cameras,geoCamera,geoCamera]){camera.setView({destination:new Cartesian3(...position),orientation:{heading:.2+results.length*.3,pitch:-.3,roll:0}});coordinates.update(camera.frameView);world.configureCoordinates(coordinates);results.push(await readOutput(48,encoder=>world.encode(encoder)));}
   worlds.push({input:item,results});
  }
  original=await CloudKernel.prepare(b,textures,parameters,{consumerCode:planetEntry,entryPoint:'cloudPlanetControlMain',storage,workgroups:2});const controls=[];
  for(const control of planetControls(lut.parameters.bottomRadius*1000)){d.queue.writeBuffer(query,0,new Float32Array(control.world));const actual=await readOutput(48,encoder=>world.encode(encoder));d.queue.writeBuffer(query,0,new Float32Array(control.original));const reference=await readOutput(48,encoder=>original.encode(encoder));controls.push({input:control,actual,reference});}original.destroy();original=undefined;
  air=await QueryKernel.prepare(b,inputs,query,output);
  const physical={revision:1,solar:true,illuminanceLux:1,direction:[1,0,0],color:[1,.8,.6],moonIlluminanceLux:0,moonDirection:[0,0,0],moonPosition:[0,0,0],moonColor:[.6,.8,1]};
  const airQueries=airPoints.flatMap(x=>[x.originHeight,x.distance,0,0,...x.direction,0]),skyQueries=skyPoints.flatMap(x=>[x.height,0,3,x.mu,0,0,1,0]),analytic=[0,7,1,0,0,0,1,0,0,0,2,0,0,0,1,0,0,7,4,0,0,0,1,0],all=[...airQueries,...skyQueries,...analytic],count=all.length/8;
  d.queue.writeBuffer(query,0,new Float32Array(all));const lighting=[];let stableLight;
  for(const change of [{name:'sun',illuminanceLux:1},{name:'sun2',illuminanceLux:2},{name:'zero',illuminanceLux:0},{name:'moon',illuminanceLux:0,moonIlluminanceLux:.25,moonDirection:[1,0,0]},{name:'both',illuminanceLux:1,moonIlluminanceLux:.25,moonDirection:[1,0,0]},{name:'night',illuminanceLux:1,direction:[0,0,-1]}]){const light={...physical,...change,revision:lighting.length+1};inputs.capture(coordinates,light);stableLight=light;lighting.push({name:change.name,light,values:await readOutput(count*16,encoder=>air.encode(encoder,count))});}
  let stableAdmitCalls=0;const stableCapture={calls:0,coordinateChanges:0,lightChanges:0};const stableInspection={encode(encoder){stableCapture.calls++;if(coordinates.update(camera.frameView))stableCapture.coordinateChanges++;if(inputs.capture(coordinates,stableLight))stableCapture.lightChanges++;world.configureCoordinates(coordinates);inputs.beginFrame(()=>{stableAdmitCalls++;return true;});inputs.encode(encoder);air.encode(encoder,count);},endFrame(){inputs.endFrame();}};
  await frame(stableInspection);const before={...counts},beforeSerial=b.frameSubmissionSerial;for(let i=0;i<32;i++)await frame(stableInspection);const stable={before,after:{...counts},beforeSerial,afterSerial:b.frameSubmissionSerial};
  configuration.update({enabled:true,quality:'low',parameters:zeroMediumParameters});medium.request(configuration.getResolved());await medium.prepare();for(let i=0;i<128&&medium.scheduler.active.generation===sourceGeneration;i++)await frame(mi);
  if(medium.scheduler.active.generation===sourceGeneration)throw new Error('Actual replacement medium did not complete.');
  const retainedAfterReplacement=await readOutput(count*16,encoder=>air.encode(encoder,count));
  zeroInputs=await CloudAtmosphereInputs.prepare(b,medium);const zi={encode(encoder){zeroInputs.beginFrame(()=>true);zeroInputs.encode(encoder);},endFrame(){zeroInputs.endFrame();}};for(let i=0;i<16;i++)await frame(zi);
  zeroInputs.capture(coordinates,{...physical,revision:100});zeroAir=await QueryKernel.prepare(b,zeroInputs,query,output);const zeroMedium={generation:zeroInputs.current.generation,values:await readOutput(count*16,encoder=>zeroAir.encode(encoder,count)),sky:await readTexture(zeroInputs.skyTexture,32,16)};zeroAir.destroy();zeroAir=undefined;zeroInputs.destroy();zeroInputs=undefined;
  const beforeFailure=owned(),viewFactory=b.createTextureView;let failed=false,descriptorHit;
  b.createTextureView=function(texture,descriptor){if(texture.label==='Cloud sky irradiance unit lux'){descriptorHit={label:texture.label,format:texture.format,width:texture.width,height:texture.height};throw new Error('Injected exact sky view failure');}return viewFactory.call(this,texture,descriptor);};try{await CloudAtmosphereInputs.prepare(b,medium);}catch(e){failed=e.message==='Injected exact sky view failure';}finally{b.createTextureView=viewFactory;}
  const afterFailure=owned();const controller=new AbortController(),groupFactory=b.createBindGroup,cancelViewFactory=b.createTextureView,expected=medium.scheduler.active.resources;let cancelled=false,cancelView,cancelHit;
  b.createTextureView=function(texture,descriptor){const view=cancelViewFactory.call(this,texture,descriptor);if(texture.label==='Cloud sky irradiance unit lux')cancelView=view;return view;};
  b.createBindGroup=async function(descriptor){const entries=Array.from(descriptor.entries),group=await groupFactory.call(this,descriptor);if(entries.find(e=>e.binding===0)?.resource===expected.transmittance.view&&entries.find(e=>e.binding===1)?.resource===expected.multipleScattering.view&&entries.find(e=>e.binding===2)?.resource===cancelView&&cancelView!==undefined){cancelHit={bindings:entries.map(e=>e.binding),T:b.resources.get(expected.transmittance.view).id,MS:b.resources.get(expected.multipleScattering.view).id,sky:b.resources.get(cancelView).id};controller.abort(new Error('Injected cloud sky late material binding cancel'));}return group;};try{await CloudAtmosphereInputs.prepare(b,medium,controller.signal);}catch(e){cancelled=e===controller.signal.reason;}finally{b.createBindGroup=groupFactory;b.createTextureView=cancelViewFactory;}
  const afterCancel=owned();medium.destroy();const retained=await readOutput(count*16,encoder=>air.encode(encoder,count));
  report={lut,worlds,controls,lighting,skyPoints,airPoints,denied,rejection,partial,stable,stableAdmitCalls,stableCapture,zeroMedium,retainedAfterReplacement,failed,descriptorHit,cancelled,cancelHit,beforeFailure,afterFailure,afterCancel,retained,sourceGeneration,rows:inputs.statistics,errors,shaders,counts,adapter:{vendor:d.adapterInfo.vendor,architecture:d.adapterInfo.architecture},scope:'Actual transferred-canvas Backend input fixture; no ordinary Viewer/radiance/BSM acceptance.'};
 }finally{if(b.frameActive)b.abortFrame();zeroAir?.destroy();zeroInputs?.destroy();air?.destroy();original?.destroy();world?.destroy();textures?.destroy();inputs?.destroy();medium.destroy();for(const value of readers)value.destroy();storage.destroy();b.destroy();}
 report.final=owned();return report;
}
self.onmessage=async event=>{try{self.postMessage({result:await run(event.data.canvas)});}catch(error){self.postMessage({error:error.stack??String(error)});}finally{self.close();}};
