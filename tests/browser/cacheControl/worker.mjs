import jasmineRuntime from "../../../node_modules/jasmine-core/lib/jasmine-core/jasmine.js";
/** Original control assertion plus explicit control-only counterparts; no legacy Scene adapter executes here. */
async function main(){
  Object.defineProperty(self,"indexedDB",{get(){throw new Error("Scene cache control must not execute local IndexedDB");}});
  jasmineRuntime.installGlobals();const env=jasmineRuntime.jasmine.getEnv(),specs=[],suiteFailures=[];env.configure({random:false,stopOnSpecFailure:false});
  env.addReporter({specDone(result){specs.push({name:result.fullName,status:result.status,durationMs:result.duration,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack}))});},suiteDone(result){for(const failure of result.failedExpectations)suiteFailures.push({suite:result.fullName,message:failure.message,stack:failure.stack});},jasmineDone(result){postMessage({type:"result",result:{status:result.overallStatus,specs,suiteFailures,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack})),jasmineVersion:jasmineRuntime.jasmine.version}});close();}});
  await import("./controlSpec.js");await env.execute();
}
/** The test harness only starts verification, with no product timer or main resource relay. */
self.onmessage=async()=>{try{await main();}catch(error){postMessage({type:"failure",message:error instanceof Error?error.stack:String(error)});close();}};
