import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameGraph } from '../../../src/render/pipeline/frameGraph/FrameGraph.js';
import { FrameGraphExecutor } from '../../../src/render/pipeline/frameGraph/FrameGraphExecutor.js';

/** Original retained encodePasses scope: real caller owns begin/end/submit; the executor only calls already bound local stages. */
test('encodes retained plan without taking over frame or submission ownership', () => {
  const graph = new FrameGraph();
  const pass = graph.addPass({ name: 'inside-scene' });
  const plan = graph.compile();
  const seen: unknown[] = [];
  const encoder = {} as GPUCommandEncoder;
  const context = { value: 3 };
  const stage = {
    count: 0,
    encode(actual: GPUCommandEncoder, frame: typeof context) {
      assert.equal(actual, encoder);
      assert.equal(frame, context);
      this.count++;
      seen.push(frame.value);
    },
  };
  const executor = new FrameGraphExecutor(plan, [{ pass, encode: stage.encode.bind(stage) }]);
  executor.encode(encoder, context);
  executor.encode(encoder, context);
  assert.equal(stage.count, 2);
  assert.deepEqual(seen, [3, 3]);
  assert.equal(graph.compile(), plan);
  assert.equal('submissionToken' in executor, false);
  assert.equal('beginFrame' in executor, false);
});
/** Bound native callbacks follow prepared topology, independently of the caller's binding-list order. */
test('binds actual methods in stable graph order and retains receivers', () => {
  const graph = new FrameGraph();
  const consumer = graph.addPass({ name: 'consumer', dependsOn: ['producer'] });
  const producer = graph.addPass({ name: 'producer' });
  const events: number[] = [];
  const receiver = {
    pass: producer,
    value: 7,
    encode(_encoder: GPUCommandEncoder, value: number) {
      events.push(this.value + value);
    },
  };
  const executor = new FrameGraphExecutor(graph.compile(), [
    { pass: consumer, encode: (_encoder: GPUCommandEncoder, value: number) => events.push(value) },
    receiver,
  ]);
  executor.encode({} as GPUCommandEncoder, 5);
  assert.deepEqual(events, [12, 5]);
  receiver.encode = () => {
    throw new Error('Caller later replaced method');
  };
  executor.encode({} as GPUCommandEncoder, 6);
  assert.deepEqual(events, [12, 5, 13, 6]);
});
/** Actual consumer exceptions propagate immediately so the existing FrameTransaction can discard before retirement. */
test('propagates encoding failure and never invokes subsequent stages', () => {
  const graph = new FrameGraph();
  const first = graph.addPass({ name: 'fail' });
  const next = graph.addPass({ name: 'next' });
  const events: string[] = [];
  const executor = new FrameGraphExecutor<void>(graph.compile(), [
    {
      pass: first,
      encode() {
        events.push('first');
        throw new Error('failed frame stage');
      },
    },
    {
      pass: next,
      encode() {
        events.push('next');
      },
    },
  ]);
  assert.throws(() => executor.encode({} as GPUCommandEncoder, undefined), /failed frame stage/);
  assert.deepEqual(events, ['first']);
});
/** Missing/duplicate/foreign bindings represent real preparation inconsistencies, not checks to repeat during rendering. */
test('rejects incomplete duplicate or foreign stage bindings at construction', () => {
  const graph = new FrameGraph();
  const pass = graph.addPass({ name: 'p' });
  const plan = graph.compile();
  const other = new FrameGraph().addPass({ name: 'other' });
  const encode = () => {};
  assert.throws(() => new FrameGraphExecutor(plan, []), /missing/);
  assert.throws(
    () =>
      new FrameGraphExecutor(plan, [
        { pass, encode },
        { pass, encode },
      ]),
    /duplicate/
  );
  assert.throws(() => new FrameGraphExecutor(plan, [{ pass: other, encode }]), /belong/);
});
/** Snapshotting callback ownership once prevents per-frame graph rebuilds or new callback captures. */
test('keeps its original compiled plan when the builder grows', () => {
  const graph = new FrameGraph();
  const pass = graph.addPass({ name: 'original' });
  const plan = graph.compile();
  let count = 0;
  const executor = new FrameGraphExecutor<void>(plan, [
    {
      pass,
      encode() {
        count++;
      },
    },
  ]);
  graph.addPass({ name: 'later' });
  for (let frame = 0; frame < 240; frame++) {
    executor.encode({} as GPUCommandEncoder, undefined);
  }
  assert.equal(count, 240);
  assert.equal(executor.plan, plan);
  assert.notEqual(graph.compile(), plan);
});
