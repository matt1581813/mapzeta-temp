import {openFixture} from "./fixture.js";
import {ResourceClient} from "../../../src/render/resources/ResourceClient.js";
import {RESOURCE_PROTOCOL_VERSION} from "../../../src/shared/protocol/ResourceProtocol.js";

describe("Direct cache control, actual resource Worker and native storage",function(){
  let fixture,manager;
  /** Use a new native partition for each original/adapted control contract. */
  beforeEach(async function(){fixture=await openFixture();manager=fixture.cache;});
  /** Await partition cleanup before closing actual native ownership. */
  afterEach(async function(){if(manager?.active){await manager.clear();await manager.destroy();}fixture?.resources.destroy();fixture?.worker.terminate();});
  /** Original non-sensitive registration input; provider fields remain in Scene. */
  function source(revision="1"){return {sourceId:"a",authPartition:"public",contentRevision:revision};}

  // Full original case, adapted setup only; provider is unused by these policy assertions.
  it("preserves per-source policy and rejects unsupported session options", async function () {
    const provider = {};
    await manager.registerSource(source(), provider);
    expect(
      (await manager.configureSource("a", { enabled: false, ttlMs: 86400000 }))
        .enabled,
    ).toBe(false);
    await expectAsync(manager.configure({ session: true })).toBeRejected();
    await expectAsync(
      manager.configureSource("a", { maxBytes: 10 }),
    ).toBeRejected();
  });
  it("opens the real database before readiness and returns committed defaults",async function(){const stats=await manager.getStats();expect(stats.control).toEqual({enabled:false,epoch:0,ttlMs:86400000,maxBytes:67108864,maxEntries:4096});expect(stats.entries).toBe(0);expect(stats.bytes).toBe(0);expect(fixture.resources.diagnostics.admissionOutstanding).toBe(0);});
  it("forwards original registration before revision invalidation without provider cloning",async function(){const first=source(),next={...source("2"),provider:{cannotClone(){}}},order=[];await manager.registerSource(first);manager.sourceRegistered.addEventListener((options,record)=>{expect(options).toBe(next);expect(record.contentRevision).toBe("2");order.push("registered");});manager.invalidated.addEventListener(sourceId=>{expect(sourceId).toBe("a");order.push("invalidated");});await manager.registerSource(next);expect(order).toEqual(["registered","invalidated"]);const registration=fixture.sent.findLast(packet=>packet.options?.action==="register");expect(registration.options.registration.provider).toBeUndefined();expect(manager.diagnostics.registrations).toBe(0);});
  it("keeps clear separate from refresh and preserves original CAS status ordering",async function(){await manager.registerSource(source());const events=[];manager.invalidated.addEventListener(value=>events.push(value));await manager.clear();expect(events).toEqual([]);expect((await manager.checkForUpdates({sourceId:"a",knownRevision:"1",revision:"1"})).status).toBe("unchanged");expect((await manager.checkForUpdates({sourceId:"a",knownRevision:"1",revision:"2"})).status).toBe("changed");expect((await manager.checkForUpdates({sourceId:"a",knownRevision:"1",revision:"3"})).status).toBe("superseded");expect(events).toEqual(["a"]);});
  it("isolates retired connections while retaining committed partition policy",async function(){await manager.configure({enabled:true,maxEntries:32,maxBytes:4096});const old=manager.id;await manager.destroy();manager=await fixture.resources.openCache({applicationId:"mapzeta-cache-control",partitionId:fixture.partitionId});expect(manager.id).not.toBe(old);expect((await manager.getStats()).control.enabled).toBe(true);await expectAsync(fixture.resources.requestCache({action:"stats",cacheId:old}).promise).toBeRejected();expect((await manager.getStats()).control.maxEntries).toBe(32);expect(fixture.resources.active).toBe(true);});
  it("forwards cross-connection BroadcastChannel invalidations from the child",async function(){await manager.registerSource(source());const other=await openFixture(fixture.partitionId);let timer;try{const received=new Promise((resolve,reject)=>{manager.invalidated.addEventListener(resolve);timer=setTimeout(()=>reject(new Error("No native broadcast invalidation")),2000);});await other.cache.invalidate({sourceId:"a"});expect(await received).toBe("a");}finally{clearTimeout(timer);await other.cache.destroy();other.resources.destroy();other.worker.terminate();}});
  it("settles controls after 100 rounds without retaining registration/request ledgers",async function(){for(let index=0;index<100;index++)await manager.registerSource(source(String(index)));await manager.getStats();expect(manager.diagnostics.pending).toBe(0);expect(manager.diagnostics.registrations).toBe(0);expect(fixture.resources.diagnostics.pending).toBe(0);expect(fixture.resources.diagnostics.remoteInFlight).toBe(0);expect(fixture.resources.diagnostics.admissionOutstanding).toBe(0);});
  it("reports an actual native-open failure and reopens on the same resource connection",async function(){const worker=new Worker("/testAssets/cacheControl/failingResourceWorker.js",{type:"module"}),channel=new MessageChannel(),connecting=ResourceClient.connect(channel.port1);worker.postMessage({type:"initialize",version:RESOURCE_PROTOCOL_VERSION,port:channel.port2},[channel.port2]);const resources=await connecting;let cache;try{await expectAsync(resources.openCache({applicationId:"open-failure",partitionId:crypto.randomUUID()})).toBeRejectedWithError(/controlled native cache open failure/);cache=await resources.openCache({applicationId:"open-failure",partitionId:crypto.randomUUID()});expect((await cache.getStats()).entries).toBe(0);expect(resources.active).toBe(true);}finally{if(cache)await cache.destroy();resources.destroy();worker.terminate();}});
  it("closes a database opened before the initial control transaction fails",async function(){
    const worker=new Worker("/testAssets/cacheControl/transactionFailureWorker.js",{type:"module"}),channel=new MessageChannel(),connecting=ResourceClient.connect(channel.port1);let timer,cache,closed=0;
    const closing=new Promise((resolve,reject)=>{worker.onmessage=event=>{if(event.data.type==="databaseClosed"){closed++;resolve();}};timer=setTimeout(()=>reject(new Error("Opened native database was not closed after initialization failure")),1000);});
    worker.postMessage({type:"initialize",version:RESOURCE_PROTOCOL_VERSION,port:channel.port2},[channel.port2]);const resources=await connecting;
    try{await expectAsync(resources.openCache({applicationId:"transaction-failure",partitionId:crypto.randomUUID()})).toBeRejectedWithError(/controlled initial native transaction failure/);await closing;expect(closed).toBe(1);cache=await resources.openCache({applicationId:"transaction-failure",partitionId:crypto.randomUUID()});expect((await cache.getStats()).entries).toBe(0);expect(resources.active).toBe(true);}
    finally{clearTimeout(timer);if(cache)await cache.destroy();resources.destroy();worker.terminate();}
  });
});
