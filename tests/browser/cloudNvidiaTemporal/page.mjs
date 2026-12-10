import {WorkerEventQueue} from '/dist/WorkerEventQueue.js';

/** Explicit finite start only: loading the page does not create a Worker or ask for a GPU.
 * @param {'regression'|'temporal'} stage Reviewed frozen Worker selection.
 * @returns {void} Installs original screenshot/result accessors and transfers the one canvas.
 * @throws {Error} Unknown stage, absent native evidence collector or Worker protocol error.
 */
window.startReviewedNvidia=stage=>{
 if(stage!=='regression'&&stage!=='temporal')throw new Error('Unknown frozen NVIDIA stage');
 if(typeof window.cloudNvidiaMetadata!=='function')throw new Error('Native evidence collector required');
 const queue=new WorkerEventQueue(),worker=new Worker(stage==='regression'?'/dist/nvidiaRegressionWorker.js':'/dist/nvidiaTemporalWorker.js',{type:'module'});
 window.cloudWorker=worker;window.nextEvent=()=>queue.next();window.captureDone=()=>worker.postMessage({captureDone:true});window.nvidiaMetadata=queue.metadata;
 // Keep metadata available to the host immediately, including failures before a final fixture envelope.
 worker.onmessage=event=>{try{queue.push(event.data);if(event.data.type==='cloudNvidiaInitialization')void window.cloudNvidiaMetadata(stage,event.data);}catch(error){queue.fail(error);}};
 worker.onerror=event=>queue.fail(new Error(event.message));
 const canvas=document.querySelector('canvas').transferControlToOffscreen();worker.postMessage({canvas},[canvas]);
};
