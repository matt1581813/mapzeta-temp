import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {DevtoolsConnection} from '../../tools/performance/DevtoolsConnection.mjs';

/** External socket seam: WebSocket.send silently discards messages after close. */
class ClosedSocket extends EventTarget {
  /** Match the external socket's closed-send behavior without a browser. */
  send() {}
  /** Deliver the actual transport transition to the production connection. */
  close() {this.dispatchEvent(new Event('close'));}
}

/** Require a real transport rejection; a never-settled Promise is the regression. */
async function _closedRejection(request) {
  await assert.rejects(Promise.race([
    request,
    delay(50).then(()=>{throw new Error('Closed transport left the request pending');}),
  ]), /Test browser CDP connection closed/);
}

test('socket close rejects an outstanding native request', async()=>{
  const socket=new ClosedSocket(),connection=new DevtoolsConnection(socket);
  const request=connection.send('IO.read',{handle:'owned-stream'});
  socket.close();
  await _closedRejection(request);
});

test('cleanup cannot send an unanswerable request after socket close', async()=>{
  const socket=new ClosedSocket(),connection=new DevtoolsConnection(socket);
  socket.close();
  await _closedRejection(connection.send('IO.close',{handle:'owned-stream'}));
});

test('waiting after socket close rejects instead of hanging', async()=>{
  const socket=new ClosedSocket(),connection=new DevtoolsConnection(socket);
  socket.close();
  await _closedRejection(connection.wait('Tracing.tracingComplete'));
});
