import "/dist/workers/resourceWorker.js";

// Test-only observation of the formal Resource Worker. The original entry/runtime and native port still execute every request.
const initialize=self.onmessage;
/** Intercept only our test-owned port's send boundary to verify that actual native transfer detaches result buffers. */
self.onmessage=event=>{
  const port=event.data.port,nativePost=port.postMessage;
  /** Pass the exact packet and transfer list through the native implementation, then report detached byte lengths to the test owner. */
  port.postMessage=function(packet,transfer=[]){
    if(packet.type==="result"&&(packet.operation==="terrainFill"||packet.operation==="ellipsoid")&&packet.success){
      const before=transfer.map(buffer=>buffer.byteLength);Reflect.apply(nativePost,port,[packet,transfer]);
      self.postMessage({type:"transferred",operation:packet.operation,id:packet.id,before,after:transfer.map(buffer=>buffer.byteLength)});
    }else Reflect.apply(nativePost,port,[packet,transfer]);
  };
  Reflect.apply(initialize,self,[event]);
};
