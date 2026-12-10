import jasmineRuntime from "../../../node_modules/jasmine-core/lib/jasmine-core/jasmine.js";
/** Run original core policy/in-flight specs plus native HTTP supplements in an actual resource-side Worker. */
async function main(origin){
  self.fixtureOrigin=origin;jasmineRuntime.installGlobals();const env=jasmineRuntime.jasmine.getEnv(),specs=[],suiteFailures=[];env.configure({random:false,stopOnSpecFailure:false});
  env.addReporter({specDone(result){specs.push({name:result.fullName,status:result.status,durationMs:result.duration,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack}))});},suiteDone(result){for(const failure of result.failedExpectations)suiteFailures.push({suite:result.fullName,message:failure.message,stack:failure.stack});},jasmineDone(result){postMessage({type:"result",result:{status:result.overallStatus,specs,suiteFailures,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack})),jasmineVersion:jasmineRuntime.jasmine.version}});close();}});
  await import("./fixtures/PersistentResourceCachePolicySpec.js");await import("./fixtures/PersistentResourceCacheInflightSpec.js");await import("./httpSpec.js");await import("./admissionSpec.js");await env.execute();
}
/** Accept only the test's HTTP source once; ordinary product protocols do not import this harness. */
self.onmessage=async(event)=>{try{await main(event.data.origin);}catch(error){postMessage({type:"failure",message:error instanceof Error?error.stack:String(error)});close();}};
