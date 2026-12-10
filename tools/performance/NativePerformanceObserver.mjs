import {open,writeFile} from 'node:fs/promises';
import {DevtoolsConnection} from './DevtoolsConnection.mjs';

/** Native trace/heap observation of an owned test browser;no debugger,profiler,forced GC or GPU idle request is enabled. */
export class NativePerformanceObserver{
  /** @param {DevtoolsConnection} connection Actual local root/Worker CDP transport. */
  constructor(connection){this.connection=connection;}
  /** Open native observation before creating the measured scene.
   * @param {{send:(method:string,params?:object)=>Promise<object>}} browserSession Owned browser root session;launch includes enable-automation and remote-debugging-port=0 for endpoint discovery only.
   * @param {boolean} presentation Include native Blink/Viz/GPU task detail for a short presentation diagnostic.
   * @param {boolean} gcOnly Exclude ordinary V8/timeline frame events for bounded long GC capture;original GC categories remain enabled.
   * @param {boolean} frameTimeline Include native frame-delivery events with GC-only capture,without enabling all V8 activity.
   * @param {number} traceBufferSizeInKb Bounded host-configured native ring capacity;default64MiB,not JS heap or a product allocation.
   * @returns {Promise<NativePerformanceObserver>} Controller for boundary-only heap queries and one finite trace.
   * @throws {Error} Actual native transport or tracing failure.
   * Modification: Codex,2026-10-31 — qualify long tails in the ordinary Worker without GPU/rAF wrappers or numeric frame arrays.
   */
  static async start(browserSession,presentation=false,gcOnly=false,frameTimeline=false,traceBufferSizeInKb=65536){const connection=await DevtoolsConnection.connect(browserSession),observer=new this(connection),categories=['disabled-by-default-v8.gc','blink.user_timing','cppgc','disabled-by-default-cppgc'];if(!gcOnly)categories.push('devtools.timeline','v8');else if(frameTimeline)categories.push('devtools.timeline');if(presentation)categories.push('blink','gpu','viz','cc','toplevel');observer.categories=categories;await connection.send('Tracing.start',{transferMode:'ReturnAsStream',traceConfig:{recordMode:'recordContinuously',traceBufferSizeInKb,includedCategories:categories,excludedCategories:['*']}});return observer;}
  /** Attach only the two actual owned Workers and main page for boundary heap queries and realm identity marks.
   * @param {string} sceneUrl Exact Scene Worker script URL from the owned page.
   * @param {string} resourceUrl Exact Resource Worker script URL from the owned page.
   * @param {string} pageId Native target id of the owned main page.
   * @returns {Promise<void>} Three actual flattened sessions,without pausing or enabling Debugger.
   * @throws {Error} Missing native target or rejected attachment.
   */
  async attachTargets(sceneUrl,resourceUrl,pageId){const targets=await this.connection.send('Target.getTargets'),scene=targets.targetInfos.find(item=>item.url===sceneUrl&&item.type==='worker'),resource=targets.targetInfos.find(item=>item.url===resourceUrl&&item.type==='worker');if(scene===undefined||resource===undefined)throw new Error('Actual owned Scene/Resource Worker targets are unavailable for heap observation');this.targets={scene:{id:scene.targetId,url:scene.url},resource:{id:resource.targetId,url:resource.url},main:{id:pageId}};this.sceneSession=(await this.connection.send('Target.attachToTarget',{targetId:scene.targetId,flatten:true})).sessionId;this.resourceSession=(await this.connection.send('Target.attachToTarget',{targetId:resource.targetId,flatten:true})).sessionId;this.mainSession=(await this.connection.send('Target.attachToTarget',{targetId:pageId,flatten:true})).sessionId;await this.connection.send('Runtime.evaluate',{expression:"performance.mark('mapzeta.resource.identity'); true",returnByValue:true},this.resourceSession);await this.connection.send('Runtime.evaluate',{expression:"performance.mark('mapzeta.main.identity'); true",returnByValue:true},this.mainSession);}
  /** Mark a measured-window boundary in the actual Scene realm;never called from a frame loop.
   * @param {string} name Unique retained phase or identity name,owned by the finite test plan.
   * @returns {Promise<{startTime:number,timeOrigin:number,utc:number,before:number,after:number}>} Native mark/origin in milliseconds,plus Date.now UTC bracketed by two performance.now reads for bounded cross-clock correlation.
   * @throws {Error} Native evaluation failure;no main-thread timestamp is substituted.
   */
  async markScene(name){const result=await this.connection.send('Runtime.evaluate',{expression:`(()=>{const before=performance.now(),utc=Date.now(),after=performance.now(),mark=performance.mark(${JSON.stringify(name)});return {startTime:mark.startTime,timeOrigin:performance.timeOrigin,utc,before,after};})()`,returnByValue:true},this.sceneSession);if(result.exceptionDetails!==undefined)throw new Error('Scene phase mark failed: '+JSON.stringify(result.exceptionDetails));return result.result.value;}
  /** Query the three real execution realms only outside measured windows.
   * @returns {Promise<{at:number,scene:{usedSize:number,totalSize:number,embedderHeapUsedSize:number,backingStorageSize:number},resource:{usedSize:number,totalSize:number,embedderHeapUsedSize:number,backingStorageSize:number},main:{usedSize:number,totalSize:number,embedderHeapUsedSize:number,backingStorageSize:number},targets:object}>} Actual V8/embedder/backing bytes by realm;these are not GPU VRAM.
   * @throws {Error} Native heap-query failure;no main-thread heap is substituted for a Worker measurement.
   */
  async memory(){const [scene,resource,main]=await Promise.all([this.connection.send('Runtime.getHeapUsage',{},this.sceneSession),this.connection.send('Runtime.getHeapUsage',{},this.resourceSession),this.connection.send('Runtime.getHeapUsage',{},this.mainSession)]);return {at:Date.now(),scene,resource,main,targets:this.targets};}
  /** Begin an explicitly requested allocation-source diagnostic on the actual Scene isolate.
   * @param {number} samplingInterval Fixed byte interval from the owned diagnostic configuration;65536samples transient allocation sources without recording every object.
   * @returns {Promise<void>} Activates native sampling including subsequently collected objects;no profile query,forced GC or frame hook is added.
   * @throws {Error} Actual CDP/agent failure;the caller preserves the diagnostic as failed.
   */
  async startAllocationSampling(samplingInterval){await this.connection.send('HeapProfiler.startSampling',{samplingInterval,includeObjectsCollectedByMinorGC:true,includeObjectsCollectedByMajorGC:true},this.sceneSession);this.allocationSamplingActive=true;this.allocationSamplingInterval=samplingInterval;}
  /** Stop native allocation sampling only after the measured phase and preserve its raw profile.
   * @param {string} path New retained JSON destination;existing evidence must not be overwritten.
   * @returns {Promise<{path:string,samplingInterval:number,samples:number}>} Profile identity and sampled allocation count,not exact allocated/reclaimed object counts.
   * @throws {Error} Actual native stop or file failure;no empty profile is substituted.
   */
  /** Diagnostic-only V8 sampling profile of the Scene Worker. @param intervalUs Sampling interval in microseconds. */
  async startCpuProfile(intervalUs){await this.connection.send('Profiler.enable',{},this.sceneSession);await this.connection.send('Profiler.setSamplingInterval',{interval:intervalUs},this.sceneSession);await this.connection.send('Profiler.start',{},this.sceneSession);this.cpuProfileIntervalUs=intervalUs;}
  /** @param path New .cpuprofile file. @returns Written path and sample count. */
  async stopCpuProfile(path){const {profile}=await this.connection.send('Profiler.stop',{},this.sceneSession);await this.connection.send('Profiler.disable',{},this.sceneSession);await writeFile(path,JSON.stringify(profile)+'\n',{flag:'wx'});return {path,intervalUs:this.cpuProfileIntervalUs,samples:profile.samples.length};}
  async stopAllocationSampling(path){const result=await this.connection.send('HeapProfiler.stopSampling',{},this.sceneSession);this.allocationSamplingActive=false;await writeFile(path,JSON.stringify(result.profile)+'\n',{flag:'wx'});return {path,samplingInterval:this.allocationSamplingInterval,samples:result.profile.samples.length};}
  /** End and stream the actual native trace to retained storage.
   * @param {string} path New evidence file;existing evidence is never overwritten.
   * @returns {Promise<object>} Actual trace completion facts,including native dataLossOccurred.
   * @throws {Error} Actual native stream/file failure;the caller retains its failed run.
   * Modification: Codex,2026-10-31 — bound each CDP stream chunk and retain export progress for an observed stalled native export.
   * Modification: Codex,2026-10-31 — observe completion and end-request rejection together;an already-closed transport must not leave an orphaned rejected wait.
   */
  async finish(path){const progress=this.exportState={operation:'Tracing.end',bytesWritten:0,reads:0};const [state]=await Promise.all([this.connection.wait('Tracing.tracingComplete'),this.connection.send('Tracing.end')]);progress.completion=state;const file=await open(path,'wx');try{for(;;){progress.operation='IO.read';const row=await this.connection.send('IO.read',{handle:state.stream,size:262144});progress.reads++;const bytes=Buffer.from(row.data,row.base64Encoded?'base64':'utf8');progress.operation='file.write';await file.writeFile(bytes);progress.bytesWritten+=bytes.length;if(row.eof)break;}}finally{await file.close();progress.operation='IO.close';await this.connection.send('IO.close',{handle:state.stream});}progress.operation='completed';return {...state,bytesWritten:progress.bytesWritten,reads:progress.reads};}
  /** Close only the owned observer socket after export. */
  close(){this.connection.close();}
}
