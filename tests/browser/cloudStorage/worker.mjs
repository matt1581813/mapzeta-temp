import {WebGPUBackend} from '../../../src/render/gpu/WebGPUBackend.ts';
import {CloudKernel} from '../../../src/render/features/volume/clouds/CloudKernel.ts';
import {CloudStorageWorkspace} from '../../../src/render/features/volume/clouds/CloudStorageWorkspace.ts';
import {CloudTextureSet} from '../../../src/render/features/volume/clouds/CloudTextureSet.ts';
import {captureCloudParameters} from '../../../src/render/features/volume/clouds/CloudParameters.ts';
import {createScenarios} from '../../fixtures/cloudWgslFoundation/scenarios.mjs';
import {assertCloudStorageReference} from './assertCloudStorageReference.mjs';
import code from '../cloudWgslFoundation/queryEntry.wgsl';
import {CloudKernel as BaselineKernel} from '../../../.ai/.doc/2026-11-15-cloud-storage-integration/baseline/src/render/features/volume/clouds/CloudKernel.ts';

/** Fail on actual evidence, preserving the current stage in the final report. */
function check(value,message){if(!value)throw new Error(message);}
/** No production decision is copied: this is an on-demand Manager ledger snapshot. */
function stats(manager){const result={};manager.readStatsInto(result);return result;}
/** Require successful actual Pool admission. */
function allocate(pool,bytes){const value=pool.tryAllocate(bytes);check('slot' in value,'Pool allocation failed');return value;}
/** Native map only after original submission, without a queue completion wait. */
async function read(buffer,bytes){await buffer.mapAsync(GPUMapMode.READ);try{return buffer.getMappedRange().slice(0,bytes);}finally{buffer.unmap();}}
/** The existing Scene inspection borrows one original encoder; native Worker rAF triggers each new frame. */
async function draw(backend,inspection){backend.setFrameInspection(inspection);try{await new Promise(requestAnimationFrame);backend.draw();}finally{backend.setFrameInspection(undefined);}}
/** Compare real GPU byte outputs and require finite, nonempty cloud results. */
function compare(bytes,offset,expected){const actual=new Uint32Array(bytes,offset,expected.length);for(let i=0;i<actual.length;i++)check(actual[i]===expected[i],`GPU mismatch at ${i}`);}

/** Run one bounded same-device old/new cloud kernel and storage lifecycle acceptance. */
async function run(options){
 const report={status:'running',stage:'initialize',errors:[],cases:[],counts:{buffers:0,groups:0,pipelines:0,submits:0,waits:0},adapter:null};
 let backend,textures,reference,referenceStorage,candidate,storage,resize,orphan,readback,scopedDevice;
 const pools=[],allocations=[];
 try{
  backend=await WebGPUBackend.create(options.canvas,{width:options.width,height:options.height,clearColor:[.03,.05,.08,1]},{r:.03,g:.05,b:.08,a:1});
  const d=backend.device,info=backend.adapterInfo;report.adapter={vendor:info.vendor,architecture:info.architecture,device:info.device,description:info.description};
  check(info.vendor==='nvidia'&&!/software|swiftshader|warp/i.test(JSON.stringify(report.adapter)),'Actual Worker GPU must be NVIDIA');
  report.warmup=backend.externalImageCopyWarmup;check(report.warmup.status!=='failed','Initialization warmup failed');report.extent=[backend.width,backend.height];
  d.addEventListener('uncapturederror',event=>report.errors.push(event.error.message));
  d.pushErrorScope('validation');scopedDevice=d;
  const cb=d.createBuffer.bind(d),cg=d.createBindGroup.bind(d),cp=d.createComputePipelineAsync.bind(d),qs=d.queue.submit.bind(d.queue),qw=d.queue.onSubmittedWorkDone.bind(d.queue);
  d.createBuffer=descriptor=>{report.counts.buffers++;return cb(descriptor);};d.createBindGroup=descriptor=>{report.counts.groups++;return cg(descriptor);};
  d.createComputePipelineAsync=descriptor=>{report.counts.pipelines++;return cp(descriptor);};
  d.queue.submit=commands=>{check(report.counts.submits<32,'Submit budget');qs(commands);report.counts.submits++;};d.queue.onSubmittedWorkDone=()=>{report.counts.waits++;return qw();};
  const manager=backend.initializeBufferManager({budgetBytes:262144,maximumBackings:16});
  readback=backend.createBufferResource({label:'Cloud storage readback',size:8192,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  // Small asymmetric real textures exercise existing cloud WGSL; mandatory STBN extent remains unchanged.
  const image=new ImageData(new Uint8ClampedArray([255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255]),2,2);
  const weather=await createImageBitmap(image),turbulence=await createImageBitmap(image),volume=new Uint8Array(24);
  for(let i=0;i<24;i++)volume[i]=(i*17)%256;
  const stbn=new Uint8Array(128*128*64);for(let i=0;i<stbn.length;i++)stbn[i]=i%251;
  try{textures=await CloudTextureSet.create(backend,{weather,turbulence,shape:{data:volume,width:2,height:3,depth:4},detail:{data:volume,width:2,height:3,depth:4},stbn:{data:stbn,width:128,height:128,depth:64}});}finally{weather.close();turbulence.close();}
  await draw(backend,{encode(encoder){textures.encodeMipmaps(encoder);},endFrame(accepted){textures.settlePreparation(accepted);}});
  const queries=createScenarios(4),values=new Float32Array(queries.values),inputBytes=values.byteLength,outputBytes=4*13*16,parameters=captureCloudParameters({coverage:.3});
  report.stage='dedicated';self.postMessage({progress:'NVIDIA · 专用backing与修改前真实Shader对照'});
  referenceStorage=CloudStorageWorkspace.create(backend,{label:'reference',inputBytes,outputBytes});storage=CloudStorageWorkspace.create(backend,{label:'candidate',inputBytes,outputBytes});
  d.queue.writeBuffer(referenceStorage.input.resource.resource,0,values);d.queue.writeBuffer(storage.input.resource.resource,0,values);
  reference=await BaselineKernel.prepare(backend,textures,parameters,{consumerCode:code,entryPoint:'cloudQueryMain',input:referenceStorage.input.resource.resource,output:referenceStorage.output.resource.resource,workgroups:4});
  candidate=await CloudKernel.prepare(backend,textures,parameters,{consumerCode:code,entryPoint:'cloudQueryMain',storage,workgroups:4});
  await draw(backend,{encode(encoder){reference.encode(encoder);candidate.encode(encoder);encoder.copyBufferToBuffer(referenceStorage.output.resource.resource,0,readback,0,outputBytes);encoder.copyBufferToBuffer(storage.output.resource.resource,0,readback,1024,outputBytes);},endFrame(){}});
  let bytes=await read(readback,2048);const expected=new Uint32Array(bytes.slice(0,outputBytes)),expectedFloat=new Float32Array(expected.buffer);
  report.referenceWords=Array.from(expected);report.referenceClassification=assertCloudStorageReference(expected);check(Number.isFinite(expectedFloat[40]),'High/low precision lane must be finite');compare(bytes,1024,expected);report.cases.push({name:'dedicated',exactComponents:expected.length});
  candidate.destroy();candidate=undefined;storage.destroy();storage=undefined;

  report.stage='pooled';self.postMessage({progress:'NVIDIA · 非零Pool区间与只读/可写绑定'});
  const profile={label:'cloud input BANK',usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,preferredBankBytes:4096,budgetBytes:4096,maximumAllocations:4,allocationAlignment:4,bindingMode:'range'};
  const inputPool=manager.createPool(profile),outputPool=manager.createPool({...profile,label:'cloud output BANK'});pools.push(inputPool,outputPool);
  const prefixA=allocate(inputPool,256),input=allocate(inputPool,inputBytes),prefixB=allocate(outputPool,256),output=allocate(outputPool,outputBytes);
  allocations.push([inputPool,prefixA],[inputPool,input],[outputPool,prefixB],[outputPool,output]);
  storage=CloudStorageWorkspace.borrow(backend,{pool:inputPool,allocation:input},{pool:outputPool,allocation:output});
  check(storage.input.offset===256&&storage.output.offset===256,'Nonzero binding windows');check(inputPool.free(input)===false&&outputPool.free(output)===false,'Workspace pins');
  const guard=new Uint32Array([0x12345678,0xabcdef01,0x98765432,0x13579bdf]);
  d.queue.writeBuffer(storage.input.resource.resource,0,guard);d.queue.writeBuffer(storage.output.resource.resource,0,guard);d.queue.writeBuffer(storage.input.resource.resource,storage.input.offset,values);
  candidate=await CloudKernel.prepare(backend,textures,parameters,{consumerCode:code,entryPoint:'cloudQueryMain',storage,workgroups:4});
  await draw(backend,{encode(encoder){candidate.encode(encoder);encoder.copyBufferToBuffer(storage.output.resource.resource,storage.output.offset,readback,0,outputBytes);encoder.copyBufferToBuffer(storage.output.resource.resource,0,readback,1024,16);},endFrame(){}});
  bytes=await read(readback,1040);compare(bytes,0,expected);compare(bytes,1024,guard);report.cases.push({name:'pooled',exactComponents:expected.length,offset:256,guard:true});

  report.stage='stable';const before={...report.counts},serial=backend.frameSubmissionSerial,low=values[28];
  for(let frame=0;frame<8;frame++){
   values[28]=low+(frame+1)/4;d.queue.writeBuffer(storage.input.resource.resource,storage.input.offset,values);
   await draw(backend,{encode(encoder){candidate.encode(encoder);encoder.copyBufferToBuffer(storage.output.resource.resource,storage.output.offset+160,readback,frame*4,4);},endFrame(){}});
  }
  bytes=await read(readback,32);const frames=Array.from(new Float32Array(bytes));
  frames.forEach((value,index)=>check(Math.abs(value-(expectedFloat[40]+(index+1)/4))<1e-6,'Distinct frame result'));
  const stable={name:'stable',frames,submits:report.counts.submits-before.submits,serial:backend.frameSubmissionSerial-serial,buffers:report.counts.buffers-before.buffers,groups:report.counts.groups-before.groups,pipelines:report.counts.pipelines-before.pipelines,waits:report.counts.waits-before.waits};
  check(stable.submits===8&&stable.serial===8&&stable.buffers===0&&stable.groups===0&&stable.pipelines===0&&stable.waits===0,'Stable resources');report.cases.push(stable);

  report.stage='cancellation';const controller=new AbortController(),reason=new Error('expected late cloud preparation cancellation'),original=backend.createComputePipelineAsync;
  backend.createComputePipelineAsync=async descriptor=>{const result=await original.call(backend,descriptor);controller.abort(reason);return result;};
  let cancelled=false;try{await CloudKernel.prepare(backend,textures,parameters,{consumerCode:code+'\n// distinct cancellation module',entryPoint:'cloudQueryMain',storage,workgroups:4,signal:controller.signal});}catch(error){cancelled=error===reason;}finally{backend.createComputePipelineAsync=original;}
  check(cancelled,'Original cancellation identity');let held=false;try{storage.destroy();}catch{held=true;}check(held,'Live candidate retains storage');report.cases.push({name:'cancellation',cancelled,held});

  report.stage='replacement';const oldCharge=stats(manager).budgetChargedBytes;
  let denied=false;try{CloudStorageWorkspace.create(backend,{label:'overbudget',inputBytes:200000,outputBytes:200000});}catch(error){denied=/budget-exhausted/.test(error.message);}
  check(denied&&stats(manager).budgetChargedBytes===oldCharge,'Rejected replacement preserves old storage');
  resize=CloudStorageWorkspace.create(backend,{label:'resized',inputBytes:inputBytes*2,outputBytes:outputBytes*2});
  check(stats(manager).budgetChargedBytes===oldCharge+inputBytes*2+outputBytes*2,'Old/new overlap accounting');values[28]=low;d.queue.writeBuffer(resize.input.resource.resource,0,values);
  const prepared=await CloudKernel.prepare(backend,textures,parameters,{consumerCode:code,entryPoint:'cloudQueryMain',storage:resize,workgroups:4});
  candidate.destroy();storage.destroy();candidate=prepared;storage=resize;resize=undefined;
  for(const [pool,allocation] of allocations)pool.free(allocation);allocations.length=0;for(const pool of pools)pool.destroy();pools.length=0;
  await draw(backend,{encode(encoder){candidate.encode(encoder);encoder.copyBufferToBuffer(storage.output.resource.resource,0,readback,0,outputBytes);},endFrame(){}});
  compare(await read(readback,outputBytes),0,expected);report.cases.push({name:'replacement',denied,exactComponents:expected.length});

  report.stage='retirement';let retained=false;
  await draw(backend,{encode(encoder){candidate.encode(encoder);encoder.copyBufferToBuffer(storage.output.resource.resource,0,readback,0,outputBytes);candidate.destroy();candidate=undefined;storage.destroy();storage=undefined;retained=stats(manager).retiringBackingBytes===inputBytes*2+outputBytes*2;},endFrame(){}});
  compare(await read(readback,outputBytes),0,expected);check(retained&&stats(manager).retiringBackingBytes===0,'Active-frame retirement charged until settlement');report.cases.push({name:'retirement',retained,settled:true});
  reference.destroy();reference=undefined;referenceStorage.destroy();referenceStorage=undefined;textures.destroy();textures=undefined;backend.releaseBufferResource(readback);readback=undefined;
  orphan=CloudStorageWorkspace.create(backend,{label:'device-loss',inputBytes:16,outputBytes:16});const validation=await d.popErrorScope();scopedDevice=undefined;check(validation===null,'Native validation: '+validation?.message);d.destroy();const lost=await d.lost;check(lost.reason==='destroyed','Actual loss');backend.invalidateDevice();orphan.destroy();orphan=undefined;
  check(stats(manager).budgetChargedBytes===0,'Final manager zero');backend.destroy();report.final={buffers:backend.bufferCount,textures:backend.textureCount,registry:backend.resources.resourceCount,manager:stats(manager)};
  check(report.final.buffers===0&&report.final.textures===0&&report.final.registry===0&&report.counts.waits===0,'Final resources/waits');report.cases.push({name:'device-loss',reason:lost.reason});
  check(report.errors.length===0,'Unexpected WebGPU errors');report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);}
 finally{
  if(scopedDevice){try{const error=await scopedDevice.popErrorScope();if(error)report.errors.push(error.message);}catch(error){report.errors.push(String(error));}}
  try{if(backend?.frameActive)backend.abortFrame();candidate?.destroy();reference?.destroy();storage?.destroy();resize?.destroy();referenceStorage?.destroy();orphan?.destroy();for(const [pool,a] of allocations)pool.free(a);for(const pool of pools)pool.destroy();textures?.destroy();if(readback&&!backend.destroyed)backend.releaseBufferResource(readback);backend?.destroy();}
  catch(error){report.errors.push('cleanup: '+String(error));report.status='failed';}
  if(backend?.destroyed)report.cleanup={buffers:backend.bufferCount,textures:backend.textureCount,registry:backend.resources.resourceCount};
 }
 return report;
}
self.onmessage=async event=>{try{self.postMessage(await run(event.data));}catch(error){self.postMessage({status:'failed',failure:String(error)});}finally{self.close();}};
