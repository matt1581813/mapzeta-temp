const records=new Map();
/** Create one real receiver-local test policy. Pixel readback belongs to this external policy, not to a fake Scene/GPU implementation.
 * @param {{key:string,mode:'green'|'all'|'none',hold?:boolean}} options Fixture identity, missing-image decision and optional externally completed readiness.
 * @returns {{readyPromise?:Promise<void>,shouldDiscardImage:(image:ImageBitmap)=>boolean,destroy:()=>void}} Actual callback/readiness/cleanup contract.
 */
export function createTileDiscardPolicy(options){const canvas=new OffscreenCanvas(1,1),context=canvas.getContext("2d",{willReadFrequently:true}),record={calls:0,discarded:0,destroyed:0,image:undefined,release:undefined};records.set(options.key,record);const readyPromise=options.hold?new Promise(resolve=>{record.release=resolve;}):undefined;return {...(readyPromise===undefined?{}:{readyPromise}),
  /** Inspect actual decoded source pixels at the application policy boundary. The engine retains bitmap ownership. */
  shouldDiscardImage(image){record.calls++;record.image=image;context.clearRect(0,0,1,1);context.drawImage(image,0,0);const pixel=context.getImageData(0,0,1,1).data,discard=options.mode==="all"||(options.mode==="green"&&pixel[1]>200&&pixel[0]<20);if(discard)record.discarded++;return discard;},
  /** Observe real source-owned cleanup without closing any caller bitmap. */
  destroy(){record.destroyed++;},
};}
/** Complete the actual pending preparation of a fixture policy in its own Worker.
 * @param {string} key Receiver-local policy identity.
 * @returns {void} Resolves genuine preparation; it does not directly change any Scene/image state.
 */
export function releaseReady(key){records.get(key).release?.();}
/** Inspect only external policy facts for the native lifetime gate.
 * @param {string} key Receiver-local policy identity.
 * @returns {{calls:number,discarded:number,destroyed:number,bitmapWidth:number|undefined}} Detached counters and actual native bitmap lifetime.
 */
export function inspectPolicy(key){const record=records.get(key);return {calls:record.calls,discarded:record.discarded,destroyed:record.destroyed,bitmapWidth:record.image?.width};}
