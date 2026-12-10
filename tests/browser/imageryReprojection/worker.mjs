import jasmineRuntime from "../../../node_modules/jasmine-core/lib/jasmine-core/jasmine.js";
/** Execute all three original native reprojection specs in a real Worker, preserving their texel/sRGB/stress assertions. */
async function main(){
  self.__CESIUM_WEBGPU_SHADER_HARDWARE_GATE__=true;self.hardwareAdapterInfos=[];self.reprojectionMetrics=[];jasmineRuntime.installGlobals();const env=jasmineRuntime.jasmine.getEnv(),specs=[],suiteFailures=[];env.configure({random:false,stopOnSpecFailure:false});
  env.addReporter({specDone(result){specs.push({name:result.fullName,status:result.status,durationMs:result.duration,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack}))});},suiteDone(result){for(const failure of result.failedExpectations)suiteFailures.push({suite:result.fullName,message:failure.message,stack:failure.stack});},jasmineDone(result){postMessage({type:"result",result:{status:result.overallStatus,specs,suiteFailures,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack})),adapters:self.hardwareAdapterInfos,metrics:self.reprojectionMetrics,jasmineVersion:jasmineRuntime.jasmine.version}});close();}});
  await import("./originalHardwareSpec.mjs");await import("./profileLifecycleSpec.mjs");await env.execute();
}
/** Only a bounded test launch message starts the hardware run; this harness is absent from normal product entries. */
self.onmessage=async()=>{try{await main();}catch(error){postMessage({type:"failure",message:error instanceof Error?error.stack:String(error)});close();}};
