import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DevtoolsConnection} from '../../tools/performance/DevtoolsConnection.mjs';
import {NativePerformanceObserver} from '../../tools/performance/NativePerformanceObserver.mjs';

/** External transport seam;the actual connection owns request and event rejection. */
class ClosedSocket extends EventTarget {
  /** Match WebSocket's discarded closed send. @returns {void} No native response exists. */
  send() {}
  /** Deliver the real close transition. @returns {void} The owned socket becomes unavailable. */
  close(){this.dispatchEvent(new Event('close'));}
}

test('trace export on a closed native connection rejects without orphaning its completion wait',async()=>{
  const socket=new ClosedSocket(),connection=new DevtoolsConnection(socket),observer=new NativePerformanceObserver(connection);
  socket.close();
  await assert.rejects(observer.finish('unopened-trace-output.json'),/Test browser CDP connection closed/);
  await new Promise(resolve=>setImmediate(resolve));
});
