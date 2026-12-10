import {ResourceBlobCache} from "../../../src/resource/cache/ResourceBlobCache.js";

describe("Resource/ResourceBlobCache actual native HTTP",function(){
  let cache,binding;
  beforeEach(async function(){cache=new ResourceBlobCache({applicationId:"native-http",partitionId:crypto.randomUUID()});await cache.configure({enabled:true,ttlMs:60000});await cache.registerSource({sourceId:"source",authPartition:"public",contentRevision:"1",key:{headers:["x-identity"]}});binding=cache.createSourceBinding("source");});
  afterEach(async function(){await cache.clear();cache.destroy();});
  it("replaces a fresh model catalog when its declared byte length changes", async function() {
    await cache.registerSource({sourceId:"model",authPartition:"public",contentRevision:"v1"});
    const modelBinding=cache.createSourceBinding("model");
    const url=self.fixtureOrigin+"/model-catalog";
    const model=await modelBinding.registerModel(self.fixtureOrigin+"/tile.mztt","v1");
    const read=size=>modelBinding.requestBounded({url, method:"GET", credentials:"omit"}, {
      byteLength:size,variant:"catalog:"+size,modelBlock:{model,id:"catalog"}
    });
    const first=await read(3);
    modelBinding.accept(first.blob);
    await cache.getStats();
    const changed=await read(4);
    expect(changed.hit).toBeFalse();
    expect(await changed.blob.text()).toBe("abcd");
    modelBinding.accept(changed.blob);
    await cache.getStats();
    const warm=await read(4);
    expect(warm.hit).toBeTrue();
    expect(await warm.blob.text()).toBe("abcd");
  });
  it("returns real network bytes, writes only after acceptance and then serves disk bytes",async function(){const url=`${self.fixtureOrigin}/fresh`,first=await binding.request({url,shareKey:"fresh"});expect(await first.text()).toBe("fresh");expect((await cache.getStats()).entries).toBe(0);binding.accept(first);expect((await cache.getStats()).entries).toBe(1);const second=await binding.request({url,shareKey:"fresh"});expect(await second.text()).toBe("fresh");expect((await cache.getStats()).hits).toBe(1);const identity=binding.ticketIdentity(second);expect(identity).toHaveSize(6);expect(Object.isFrozen(identity)).toBeTrue();expect(binding.ticketIdentity(second)).toBe(identity);binding.release(first);binding.release(second);expect(binding.hasPending(second)).toBeFalse();expect(binding.ticketIdentity(second)).toBeUndefined();});
  it("uses conditional native HTTP 304 and preserves the matched body",async function(){const url=`${self.fixtureOrigin}/conditional`,first=await binding.request({url});binding.accept(first);await cache.getStats();const second=await binding.request({url});expect(await second.text()).toBe("conditional");expect((await cache.getStats()).revalidated).toBe(1);binding.release(first);binding.release(second);});
  it("honours native no-store responses and does not persist rejected bytes",async function(){const first=await binding.request({url:`${self.fixtureOrigin}/noStore`});binding.accept(first);expect((await cache.getStats()).entries).toBe(0);const rejected=await binding.request({url:`${self.fixtureOrigin}/fresh`});binding.reject(rejected);binding.accept(rejected);expect((await cache.getStats()).entries).toBe(0);});
  it("separates native credentials/header request identity and propagates HTTP errors",async function(){const url=`${self.fixtureOrigin}/identity`,first=await binding.request({url,headers:{"x-identity":"one"}});binding.accept(first);await cache.getStats();const second=await binding.request({url,headers:{"x-identity":"two"}});expect(await second.text()).toBe("two");binding.accept(second);expect((await cache.getStats()).entries).toBe(2);await expectAsync(binding.request({url:`${self.fixtureOrigin}/missing`})).toBeRejectedWith(jasmine.objectContaining({statusCode:404}));});
});
