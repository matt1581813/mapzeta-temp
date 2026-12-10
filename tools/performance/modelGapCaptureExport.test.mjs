import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {finishModelGapCapture} from '../runModelGapCapture.mjs';

/** The real host exporter must retain samples when the external CDP stream fails. */
test('numeric evidence survives native trace export failure',async()=>{
  const root=resolve('.tmp/.build/modelGapCapture');await mkdir(root,{recursive:true});const out=await mkdtemp(resolve(root,'exportFailure-'));
  const samples={outcome:'event',event:{intervalMs:30},numericBytes:720896,errors:[],rows:[[1,2,3]]};let closed=0;
  const worker={url(){return 'test-only-boundary';},async evaluate(){return samples;}};
  const observer={categories:['test-only'],exportState:{completion:{dataLossOccurred:false},bytesWritten:0},async finish(){assert.deepEqual(JSON.parse(await readFile(resolve(out,'samples.json'),'utf8')),samples);throw new Error('external stream timeout');},close(){closed++;}};
  const result=await finishModelGapCapture(worker,observer,out,1000);assert.match(result.traceError,/external stream timeout/);assert.equal(result.sampleError,undefined);assert.equal(result.outcome,'event');assert.equal(closed,1);
  assert.equal(JSON.parse(await readFile(resolve(out,'captureReceipt.json'),'utf8')).traceExportState.completion.dataLossOccurred,false);
});

/** Failure to read the external Worker still preserves an independently completed trace. */
test('sample failure remains explicit and does not discard native receipt',async()=>{
  const out=await mkdtemp(resolve('.tmp/.build/modelGapCapture/exportSampleFailure-'));const worker={url(){return 'test-only-boundary';},async evaluate(){throw new Error('Worker boundary failed');}};
  const observer={categories:['test-only'],async finish(path){await writeFile(path,'{}');return {dataLossOccurred:false};},close(){}};
  const result=await finishModelGapCapture(worker,observer,out,1000);assert.match(result.sampleError,/Worker boundary failed/);assert.equal(result.trace.bytes,2);assert.equal(result.traceError,undefined);
});
