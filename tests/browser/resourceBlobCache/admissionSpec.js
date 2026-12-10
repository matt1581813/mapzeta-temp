import {ResourceBlobCache} from "../../../src/resource/cache/ResourceBlobCache.js";
import Resource from "./transportSeam.js";

describe("Resource/ResourceBlobCache actual completion and write admission",function(){
  let cache,original;
  beforeEach(function(){cache=new ResourceBlobCache({applicationId:"admission",partitionId:crypto.randomUUID()});original=Resource._Implementations.fetch;});
  afterEach(function(){Resource._Implementations.fetch=original;cache.destroy();});
  it("keeps the last native operation pending until cancellation actually completes",async function(){
    const native=[];Resource._Implementations.fetch=function(options){return new Promise(resolve=>{native.push({options,resolve});});};
    const controller=new AbortController(),ticket={sourceId:"source",key:"tile",controlEpoch:0,sourceEpoch:0,policyEpoch:0,keyEpoch:0},operation=cache._fetchNetwork("source",{url:"https://example.invalid/tile",responseType:"blob",includeResponseMetadata:true,shareKey:"tile",signal:controller.signal},ticket);let settled=false;
    const caught=operation.catch(error=>{settled=true;return error;});controller.abort();
    // Advance one actual event-loop turn; the simulated native transport deliberately remains unresolved.
    await new Promise(resolve=>setTimeout(resolve,0));expect(native[0].options.signal.aborted).toBeTrue();expect(settled).toBeFalse();
    const replacement=cache._fetchNetwork("source",{url:"https://example.invalid/tile",responseType:"blob",includeResponseMetadata:true,shareKey:"tile"},ticket);expect(native.length).toBe(2);expect(native[1].options.signal.aborted).toBeFalse();
    native[0].resolve({body:new Blob(["late"]),status:200,headers:{}});const error=await caught;expect(error.name).toBe("AbortError");expect(cache._inflight.size).toBe(1);native[1].resolve({body:new Blob(["new"]),status:200,headers:{}});expect(await(await replacement).body.text()).toBe("new");expect(cache._inflight.size).toBe(0);
  });
  it("bounds queued accepted Blob writes by the committed cache byte/entry policy",async function(){
    Resource._Implementations.fetch=async options=>options.includeResponseMetadata?{body:new Blob(["image"]),status:200,headers:{"cache-control":"max-age=3600"}}:new Blob(["image"]);
    await cache.configure({enabled:true});await cache.registerSource({sourceId:"source",authPartition:"public",contentRevision:"1"});const binding=cache.createSourceBinding("source"),put=cache._store.put.bind(cache._store);let gate;spyOn(cache._store,"put").and.callFake(async(...args)=>{await gate;return await put(...args);});let dropped=0;
    for(const policy of [{maxBytes:10,maxEntries:20},{maxBytes:1000,maxEntries:2}]){
      await cache.clear();await cache.configure(policy);const images=await Promise.all(["a","b","c"].map(key=>binding.request({url:`https://example.invalid/${key}`})));let finish;gate=new Promise(resolve=>{finish=resolve;});
      for(const image of images)binding.accept(image);const pending=cache.writeDiagnostics;
      // Byte and entry pressure are tested independently; always release the native gate after assertions.
      expect(pending.pendingWrites).toBe(2);expect(pending.pendingWriteBytes).toBe(10);finish();const stats=await cache.getStats();expect(stats.entries).toBe(2);expect(stats.writeAdmissionDropped).toBe(++dropped);expect(cache.writeDiagnostics.pendingWriteBytes).toBe(0);for(const image of images){expect(await image.text()).toBe("image");binding.release(image);}
    }
  });
});
