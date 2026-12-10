import jasmineRuntime from "../../../node_modules/jasmine-core/lib/jasmine-core/jasmine.js";
/** Verify actual Blob lease consumers; no native cache or HTTP work may fall back into this Scene test worker. */
async function main(origin){
  self.fixtureOrigin=origin;Object.defineProperty(self,"indexedDB",{get(){throw new Error("Scene must not execute native cache storage");}});self.fetch=()=>{throw new Error("Scene must not execute cached HTTP");};
  jasmineRuntime.installGlobals();const env=jasmineRuntime.jasmine.getEnv(),specs=[],suiteFailures=[];env.configure({random:false,stopOnSpecFailure:false});
  env.addReporter({specDone(result){specs.push({name:result.fullName,status:result.status,durationMs:result.duration,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack}))});},suiteDone(result){for(const failure of result.failedExpectations)suiteFailures.push({suite:result.fullName,message:failure.message,stack:failure.stack});},jasmineDone(result){postMessage({type:"result",result:{status:result.overallStatus,specs,suiteFailures,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack})),jasmineVersion:jasmineRuntime.jasmine.version}});close();}});
  await import("./leaseSpec.js");await env.execute();
}
/** Run once against the test's actual HTTP origin. */
self.onmessage=async event=>{try{await main(event.data.origin);}catch(error){postMessage({type:"failure",message:error instanceof Error?error.stack:String(error)});close();}};
