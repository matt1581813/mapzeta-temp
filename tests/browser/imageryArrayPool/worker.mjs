import jasmineRuntime from "../../../node_modules/jasmine-core/lib/jasmine-core/jasmine.js";
/** Run adapted original array specs and the actual mipmap integration in a real GPU Worker. */
async function main(){
  self.hardwareAdapterInfos=[];jasmineRuntime.installGlobals();const env=jasmineRuntime.jasmine.getEnv(),specs=[],suiteFailures=[];env.configure({random:false,stopOnSpecFailure:false});
  env.addReporter({specDone(result){specs.push({name:result.fullName,status:result.status,durationMs:result.duration,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack}))});},suiteDone(result){for(const failure of result.failedExpectations)suiteFailures.push({suite:result.fullName,message:failure.message,stack:failure.stack});},jasmineDone(result){postMessage({type:"result",result:{status:result.overallStatus,specs,suiteFailures,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack})),adapters:self.hardwareAdapterInfos,jasmineVersion:jasmineRuntime.jasmine.version}});close();}});
  await import("./originalHardwareSpec.mjs");await import('./residencyPressureSpec.mjs');await import('./compatibleStorageSpec.mjs');await env.execute();
}
/** A single explicit test message starts the bounded run; this harness never enters the ordinary product graph. */
self.onmessage=async()=>{try{await main();}catch(error){postMessage({type:"failure",message:error instanceof Error?error.stack:String(error)});close();}};
