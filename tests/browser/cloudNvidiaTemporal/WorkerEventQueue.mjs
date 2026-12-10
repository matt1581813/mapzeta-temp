/** Separate metadata from the unchanged screenshot/final-result protocol.
 * @property {object[]} metadata Plain initialization events retained even when an original fixture fails.
 */
export class WorkerEventQueue{
 /** @returns {WorkerEventQueue} Empty finite event stream. */
 constructor(){this.metadata=[];this.events=[];this.waiters=[];this.terminal=false;this.failure=undefined;}
 /** Receive one actual Worker message without changing its original fields.
  * @param {object} message Initialization, captureReady, result or error envelope.
  * @returns {void} Delivers fixture events, retains metadata separately. @throws {Error} Unknown/late fixture event.
  */
 push(message){if(message.type==='cloudNvidiaInitialization'){this.metadata.push(message);return;}if(this.terminal)throw new Error('Fixture event arrived after final result');if(!message.captureReady&&!Object.hasOwn(message,'result')&&!Object.hasOwn(message,'error'))throw new Error('Unknown NVIDIA fixture event');if(!message.captureReady)this.terminal=true;const waiter=this.waiters.shift();if(waiter)waiter.resolve(message);else this.events.push(message);}
 /** @param {Error} error Native Worker/page protocol error. @returns {void} Rejects pending and future waits. */
 fail(error){this.failure=error;for(const waiter of this.waiters)waiter.reject(error);this.waiters.length=0;}
 /** @returns {Promise<object>} Next original screenshot/result/error envelope. @throws {Error} Closed or failed stream. */
 next(){if(this.events.length)return Promise.resolve(this.events.shift());if(this.failure)return Promise.reject(this.failure);if(this.terminal)return Promise.reject(new Error('Fixture stream already completed'));return new Promise((resolve,reject)=>this.waiters.push({resolve,reject}));}
}
