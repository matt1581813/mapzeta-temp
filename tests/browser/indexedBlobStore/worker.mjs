import jasmineRuntime from "../../../node_modules/jasmine-core/lib/jasmine-core/jasmine.js";

/** Run original specifications inside a native resource Worker, with the actual TS store as their only product implementation. */
async function main(){
  jasmineRuntime.installGlobals();const env=jasmineRuntime.jasmine.getEnv(),specs=[],suiteFailures=[];
  env.configure({random:false,stopOnSpecFailure:false});
  env.addReporter({
    /** Preserve every unfavorable specification and its actual assertion messages. */
    specDone(result){specs.push({name:result.fullName,status:result.status,durationMs:result.duration,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack}))});postMessage({type:"progress",completed:specs.length,name:result.fullName,status:result.status});},
    /** Before/after suite errors must not disappear from a nominal count of successful specs. */
    suiteDone(result){for(const failure of result.failedExpectations)suiteFailures.push({suite:result.fullName,message:failure.message,stack:failure.stack});},
    /** Return final native results only after Jasmine completes every defined specification. */
    jasmineDone(result){postMessage({type:"result",result:{status:result.overallStatus,specs,suiteFailures,failures:result.failedExpectations.map(failure=>({message:failure.message,stack:failure.stack})),jasmineVersion:jasmineRuntime.jasmine.version}});close();},
  });
  await import("./fixtures/IndexedDbCacheStoreTransactionsSpec.js");
  await import("./fixtures/IndexedDbCacheReliabilitySpec.js");
  await import("./schemaCompatibilitySpec.js");
  await env.execute();
}
try{await main();}catch(error){postMessage({type:"failure",message:error instanceof Error?error.stack:String(error)});close();}
