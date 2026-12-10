// Original seven array-pool hardware behaviors, adapted to explicit source receipts and one actual render/compute transaction.
// Exact old test bodies and SHA are retained under artifacts/migration/imageryArrayPool/reference.
import {createHardwareOwners} from "./hardwareAdapter.js";

describe("Scene/WebGPUImageryTextureArrayPoolHardware",function(){
  let owners,backend,pool;
  beforeEach(async function(){owners=await createHardwareOwners();backend=owners.backend;pool=owners.pool;backend.device.pushErrorScope("validation");});
  afterEach(async function(){
    pool.destroy();owners.generator.destroy();for(const texture of owners.textures)backend.releaseTextureResource(texture);
    expect(backend.resources.resourceCount).toBe(0);expect(backend.resources.textureCount).toBe(0);expect(await backend.device.popErrorScope()).toBeNull();expect(owners.errors).toEqual([]);
    backend.device.removeEventListener("uncapturederror",owners.receive);backend.destroy();
  });
  /** @private Encode native 2x2 array-view readback into the caller's real encoder; mapping starts only after that caller submits. */
  function encodeLayerReadback(encoder,bank,layer,level=0){
    const device=backend.device,module=device.createShaderModule({code:`
@group(0) @binding(0) var source: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> result: array<u32, 4>;
@group(0) @binding(2) var<uniform> selected: vec4u;
@compute @workgroup_size(1)
fn main() {
  for (var i = 0u; i < 4u; i++) {
    result[i] = pack4x8unorm(textureLoad(source, vec2u(i % 2u, i / 2u), selected.x, selected.y));
  }
}`}),pipeline=device.createComputePipeline({layout:"auto",compute:{module,entryPoint:"main"}});
    const storage=device.createBuffer({size:16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),uniform=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),readback=device.createBuffer({size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    device.queue.writeBuffer(uniform,0,new Uint32Array([layer,level,0,0]));const pass=encoder.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:bank.view},{binding:1,resource:{buffer:storage}},{binding:2,resource:{buffer:uniform}}]}));pass.dispatchWorkgroups(1);pass.end();encoder.copyBufferToBuffer(storage,0,readback,0,16);
    return async()=>{try{await readback.mapAsync(GPUMapMode.READ);const result=new Uint8Array(readback.getMappedRange().slice(0));readback.unmap();return result;}finally{storage.destroy();uniform.destroy();readback.destroy();}};
  }
  /** @private Read the actual sampled array view after a native auxiliary submit, retaining the original packed texel assertion. */
  async function readLayer(bank,layer,level=0){
    const encoder=backend.device.createCommandEncoder(),read=encodeLayerReadback(encoder,bank,layer,level);backend.device.queue.submit([encoder.finish()]);return await read();
  }
  it("clears old layer ownership before recopying into a released layer (fresh-frame architecture)",async function(){
    const pixels=seed=>Uint8Array.from({length:16},(_,index)=>(seed*37+index*11)%256),a=owners.owner("a",2,"nearest",pixels(1)),b=owners.owner("b",2,"nearest",pixels(2));
    await pool.ensureResident([a.source,b.source]);const first=pool.resolveBatch([a.source,b.source]);expect(first.banks.length).toBe(1);expect(pool.statistics.copiedLayers).toBe(2);
    const freed=pool.getResidency(a.source);pool.releaseSource(a.source);expect(pool.getResidency(a.source)).toBeUndefined();expect(freed.released).toBeTrue();expect(pool.statistics.residentLayers).toBe(1);
    const cPixels=pixels(3),c=owners.owner("c",2,"nearest",cPixels);await pool.ensureResident([c.source]);const residency=pool.getResidency(c.source);
    expect(residency.bank).toBe(first.banks[0]);expect(residency.layer).toBe(freed.layer);expect(await readLayer(residency.bank,residency.layer)).toEqual(cPixels);
    const neighbour=pool.getResidency(b.source);expect(await readLayer(neighbour.bank,neighbour.layer)).toEqual(pixels(2));
  });
  it("refuses a third physical bank without mutating the batch",function(){
    const a=owners.owner("a",2,"nearest"),b=owners.owner("b",2,"linear"),c=owners.owner("c",4,"nearest"),batch=pool.beginBatch();
    expect(pool.admit(a.source,batch)).toBeTrue();expect(pool.admit(b.source,batch)).toBeTrue();const before=JSON.stringify([batch.slots,batch.layers]);expect(pool.admit(c.source,batch)).toBeFalse();expect(JSON.stringify([batch.slots,batch.layers])).toBe(before);
    expect(batch.banks.length).toBe(2);expect(batch.residencies.length).toBe(2);expect(batch.slots).toEqual([0,1]);expect(pool.getResidency(c.source)).toBeDefined();expect(batch.banks).not.toContain(pool.getResidency(c.source).bank);
  });
  it("splits an owner on a third bank without duplicating its native pixels",function(){
    const big=[];for(let index=0;index<5;index++)big.push(owners.owner(`big${index}`,2048,"nearest").source);
    const full=pool.resolveBatch(big.slice(0,4));expect(full.banks.length).toBe(1);expect(full.banks[0].layers).toBe(4);const second=pool.resolveBatch([big[4]]);expect(second.banks[0]).not.toBe(full.banks[0]);
    const other=owners.owner("other",2,"linear").source,batch=pool.beginBatch();expect(pool.admit(big[4],batch)).toBeTrue();expect(pool.admit(other,batch)).toBeTrue();expect(pool.admit(big[0],batch)).toBeFalse();expect(batch.banks.length).toBe(2);expect(batch.slots).toEqual([0,1]);expect(pool.resolveBatch([big[0]]).banks[0]).toBe(full.banks[0]);expect(pool.statistics.duplicateLayers).toBe(0);
    const ordered=pool.beginBatch();ordered.banks.push(second.banks[0],full.banks[0]);const primary=pool.getResidency(big[0]);expect(pool.admit(big[0],ordered)).toBeTrue();expect(ordered.slots).toEqual([1]);expect(ordered.residencies[0]).toBe(primary);
    // A source receipt has one private residency; retired/foreign list entries cannot be injected through the new API.
    const resident=pool.statistics.residentLayers;pool.releaseSource(big[0]);expect(pool.statistics.residentLayers).toBe(resident-1);expect(primary.released).toBeTrue();
  });
  it("keeps a live batch resolution after an unrelated three-bank split",function(){
    const big=[];for(let index=0;index<5;index++)big.push(owners.owner(`p1big${index}`,2048,"nearest").source);
    pool.resolveBatch(big.slice(0,4));const pair=[big[4],big[0]],first=pool.resolveBatch(pair);expect(first.banks.length).toBe(2);expect(first.slots).toEqual([0,1]);
    const wider=pool.beginBatch();expect(pool.admit(big[4],wider)).toBeTrue();expect(pool.admit(owners.owner("p1other",2,"linear").source,wider)).toBeTrue();expect(pool.admit(big[0],wider)).toBeFalse();expect(pool.statistics.duplicateLayers).toBe(0);
    const batch=pool.beginBatch();expect(pool.admit(big[4],batch)).toBeTrue();expect(pool.admit(big[0],batch)).toBeTrue();expect(batch.banks.length).toBe(2);pool.commitBatch(pair,batch);const again=pool.resolveBatch(pair);expect(again).toBe(first);expect(again.slots).toEqual([0,1]);expect(again.layers).toEqual(first.layers);
  });
  it("defers residency while a frame is active instead of failing (review P2)",async function(){
    backend.beginFrame();const pixels=Uint8Array.from({length:16},(_,index)=>200-index*7),a=owners.owner("p2a",2,"nearest",pixels);let settled=false;
    const resident=pool.ensureResident([a.source]).then(()=>{settled=true;});await new Promise(resolve=>setTimeout(resolve,250));expect(settled).toBeFalse();expect(pool.statistics.copySubmissions).toBe(0);backend.endFrame();await resident;
    expect(pool.statistics.copiedLayers).toBe(1);const residency=pool.getResidency(a.source);expect(residency.state).toBe("ready");expect(await readLayer(residency.bank,residency.layer)).toEqual(pixels);
  });
  it("defers residency while actual compute work occupies the shared transaction (review P2 adapted)",async function(){
    const encoder=backend.beginFrame(),module=backend.device.createShaderModule({code:"@compute @workgroup_size(1) fn main() {}"}),pipeline=backend.device.createComputePipeline({layout:"auto",compute:{module,entryPoint:"main"}}),pass=encoder.beginComputePass();pass.setPipeline(pipeline);pass.dispatchWorkgroups(1);pass.end();
    const pixels=Uint8Array.from({length:16},(_,index)=>30+index*9),a=owners.owner("p2c",2,"nearest",pixels);let settled=false;const resident=pool.ensureResident([a.source]).then(()=>{settled=true;});await new Promise(resolve=>setTimeout(resolve,100));expect(backend.frameActive).toBeTrue();expect(settled).toBeFalse();expect(pool.statistics.copySubmissions).toBe(0);
    backend.endFrame();await resident;const residency=pool.getResidency(a.source);expect(residency.state).toBe("ready");expect(await readLayer(residency.bank,residency.layer)).toEqual(pixels);
  });
  it("keeps waiting past the former 2000-spin budget (review P2)",async function(){
    backend.beginFrame();const actualGet=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(backend),"frameActive").get;let polls=0;spyOnProperty(backend,"frameActive","get").and.callFake(()=>{polls++;return actualGet.call(backend);});jasmine.clock().install();
    try{
      const a=owners.owner("p2d",2,"nearest",new Uint8Array(16));let failure;const resident=pool.ensureResident([a.source]).catch(error=>{failure=error;});
      for(let index=0;index<2200&&polls<=2100;index++){await Promise.resolve();await Promise.resolve();jasmine.clock().tick(8);}expect(polls).toBeGreaterThan(2000);expect(pool.statistics.copySubmissions).toBe(0);
      backend.endFrame();jasmine.clock().tick(8);await resident;expect(failure).toBeUndefined();expect(pool.getResidency(a.source).state).toBe("ready");
    }finally{jasmine.clock().uninstall();}
  });
  it("copies a mip chain generated by the real shared generator into the actual array view",async function(){
    const color=[17,83,211,255],pixels=Uint8Array.from({length:64},(_,index)=>color[index%4]),a=owners.owner("mipped",4,"nearest",pixels,3),result=await owners.generator.generate({texture:a.texture});expect(result.passCount).toBe(2);expect(result.submitted).toBeTrue();await pool.ensureResident([a.source]);
    const residency=pool.getResidency(a.source);expect(residency.bank.mipLevelCount).toBe(3);expect(await readLayer(residency.bank,residency.layer,1)).toEqual(Uint8Array.from({length:16},(_,index)=>color[index%4]));expect(pool.statistics.copiedLayers).toBe(1);
  });
  it("reuses a layer only after its old real frame has submitted, preserving both old and new pixels",async function(){
    const oldPixels=Uint8Array.from({length:16},(_,index)=>index*7+3),newPixels=Uint8Array.from({length:16},(_,index)=>220-index*9),a=owners.owner("old-frame",2,"nearest",oldPixels);await pool.ensureResident([a.source]);const old=pool.getResidency(a.source),encoder=backend.beginFrame(),readOld=encodeLayerReadback(encoder,old.bank,old.layer);
    pool.releaseSource(a.source);const next=owners.owner("new-frame",2,"nearest",newPixels),pending=pool.ensureResident([next.source]);await Promise.resolve();await Promise.resolve();expect(pool.statistics.copySubmissions).toBe(1);expect(pool.getResidency(next.source).layer).toBe(old.layer);
    backend.endFrame();await pending;expect(await readOld()).toEqual(oldPixels);const current=pool.getResidency(next.source);expect(await readLayer(current.bank,current.layer)).toEqual(newPixels);expect(backend.frameSubmissionSerial).toBe(1);expect(pool.statistics.copySubmissions).toBe(2);
  });
});
