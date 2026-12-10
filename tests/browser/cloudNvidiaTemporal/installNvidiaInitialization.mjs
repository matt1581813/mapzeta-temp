/** Install a test-only, one-initialization NVIDIA adapter hint and cloneable evidence wrapper.
 * The function is self-contained: preparation serializes this exact tested function before frozen bundle bytes.
 * @param {object} scope Worker global: navigator.gpu,postMessage,close; GPU API is the only mocked test boundary.
 * @returns {void} Temporarily overrides requestAdapter/requestDevice and wraps original Worker events/close.
 * @throws {Error} Native adapter/device failures propagate to the unchanged fixture's original handler.
 */
export function installNvidiaInitialization(scope){
 const send=scope.postMessage.bind(scope),close=scope.close.bind(scope),gpu=scope.navigator.gpu,originalAdapter=gpu?.requestAdapter;
 const metadata={expected:{vendor:'nvidia',architecture:'lovelace'},requestedPowerPreference:'high-performance',actual:null,phase:'installed',browser:scope.navigator.userAgent??null,productRequestOptions:null};
 let adapter,originalDevice;
 /** @private Snapshot only plain values; never send GPUAdapter/GPUDevice/native errors across Worker messages. */
 function _snapshot(){return {...metadata,actual:metadata.actual?{...metadata.actual}:null};}
 /** @private Preserve the native request methods after success, rejection or device-creation failure. */
 function _restore(){if(gpu)gpu.requestAdapter=originalAdapter;if(adapter&&originalDevice)adapter.requestDevice=originalDevice;}
 /** @private Emit a distinct metadata event which cannot be mistaken for a final fixture result. */
 function _emit(){send({type:'cloudNvidiaInitialization',metadata:_snapshot()});}
 // Original error/result/captureReady fields and transfer lists remain authoritative and unchanged.
 scope.postMessage=(message,transfer)=>{if(message.error&&metadata.phase==='device-created')metadata.phase='backend-or-fixture-after-device';const envelope={...message,nvidiaInitialization:_snapshot()};if(transfer===undefined)send(envelope);else send(envelope,transfer);};
 scope.close=()=>{_restore();metadata.phase='worker-close-requested';_emit();close();};
 if(!gpu){metadata.phase='webgpu-unavailable';_emit();return;}
 gpu.requestAdapter=async options=>{
  metadata.phase='request-adapter';metadata.productRequestOptions=options??null;
  try{adapter=await originalAdapter.call(gpu,{...options,powerPreference:'high-performance'});}
  catch(error){metadata.phase='request-adapter-failed';metadata.error=error.stack??String(error);_restore();_emit();throw error;}
  if(!adapter){metadata.phase='adapter-unavailable';_restore();_emit();throw new Error('NVIDIA acceptance: requestAdapter returned null');}
  const info=adapter.info;metadata.actual={vendor:info.vendor??null,architecture:info.architecture??null,device:info.device??null,description:info.description??null};
  if(metadata.actual.vendor!=='nvidia'||metadata.actual.architecture!=='lovelace'){metadata.phase='adapter-rejected';_restore();_emit();throw new Error('NVIDIA acceptance rejected actual adapter: '+JSON.stringify(metadata.actual));}
  metadata.phase='adapter-verified';_emit();originalDevice=adapter.requestDevice;
  adapter.requestDevice=async descriptor=>{metadata.phase='request-device';try{const device=await originalDevice.call(adapter,descriptor);metadata.phase='device-created';_emit();return device;}catch(error){metadata.phase='request-device-failed';metadata.error=error.stack??String(error);_emit();throw error;}finally{_restore();}};
  return adapter;
 };
}
