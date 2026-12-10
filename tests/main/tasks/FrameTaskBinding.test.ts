import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameTaskBinding } from '../../../src/main/tasks/FrameTaskBinding.js';
import type { MainTaskHost, MainFrameClock } from '../../../src/main/tasks/FrameTaskBinding.js';
import type {
  FrameTaskOperation,
  WorkerTaskReference,
} from '../../../src/shared/protocol/FrameTaskProtocol.js';

/** Native frame/transport boundary double; all task bookkeeping uses the production binding. */
class Host implements MainTaskHost<object>, MainFrameClock {
  readonly scene = {};
  readonly signals = new EventTarget();
  readonly commands: FrameTaskOperation[] = [];
  readonly pending = new Map<number, FrameRequestCallback>();
  readonly errors: Error[] = [];
  live = true;
  private _handle = 0;

  /** Model the owning Scene handle's real lifetime boundary. */
  requireLive(): void {
    if (!this.live) {
      throw new Error('Scene is destroyed');
    }
  }

  /** Model native postMessage's synchronous structured clone, with an asynchronous acknowledgement. */
  async sendTaskOperation(command: FrameTaskOperation): Promise<void> {
    this.commands.push(structuredClone(command));
  }

  /** Retain asynchronous subscription failures for assertion. */
  reportError(error: Error): void {
    this.errors.push(error);
  }

  /** Record a native animation callback; the test controls only its timestamp. */
  requestAnimationFrame(callback: FrameRequestCallback): number {
    const id = ++this._handle;
    this.pending.set(id, callback);
    return id;
  }

  /** Cancel the native callback by identity. */
  cancelAnimationFrame(id: number): void {
    this.pending.delete(id);
  }

  /** Deliver an already admitted low-frequency signal. */
  notify(): void {
    this.signals.dispatchEvent(new Event('frameTasks'));
  }

  /** Advance the external native-frame boundary, not the production deadline algorithm. */
  flush(timestamp: number): void {
    const [id, callback] = this.pending.entries().next().value!;
    this.pending.delete(id);
    callback(timestamp);
  }
}

/** Preserve original descriptor capture and ordered add/once/remove behavior with async Worker acknowledgements. */
test('captures Worker arguments once and preserves ordered operations', async () => {
  const host = new Host();
  const binding = new FrameTaskBinding(host, host);
  const reference = { moduleId: 'demo', version: '1', options: { value: 4 } };
  const first = binding.addWorkerTask(reference);
  reference.options.value = 9;
  const id = await first;
  await binding.enqueueWorkerCommand(reference);
  await binding.removeWorkerTask(id);
  assert.deepEqual(
    host.commands.map((command) => command.type),
    ['addWorkerTask', 'addWorkerTask', 'removeWorkerTask']
  );
  const add = host.commands[0];
  assert.equal(add?.type, 'addWorkerTask');
  if (add?.type !== 'addWorkerTask') {
    throw new Error('Missing captured command');
  }
  assert.equal((add.module.options as { value: number }).value, 4);
  assert.equal(add.once, false);
  const once = host.commands[1];
  assert.equal(once?.type === 'addWorkerTask' && once.once, true);
  assert.equal(host.commands[2]?.type === 'removeWorkerTask' && host.commands[2].id, id);
  await assert.rejects(binding.addWorkerTask((() => {}) as unknown as WorkerTaskReference), TypeError);
  binding.destroy();
});

/** Preserve main-local callback identity, signal coalescing and deferred deadlines. */
test('keeps callbacks local and coalesces into one native main-frame run', (context) => {
  const host = new Host();
  const binding = new FrameTaskBinding(host, host);
  const callback = context.mock.fn();
  binding.addMainTask(callback);
  binding.addMainTask(() => {});
  assert.deepEqual(host.commands, [{ type: 'setMainFrameTasks', enabled: true, intervalFrames: 5 }]);
  host.notify();
  host.notify();
  host.notify();
  assert.equal(host.pending.size, 1);
  host.flush(0);
  assert.deepEqual(callback.mock.calls[0]?.arguments, [host.scene, 0]);
  host.notify();
  host.flush(4);
  assert.equal(callback.mock.callCount(), 1);
  assert.equal(host.pending.size, 1);
  host.flush(100);
  assert.equal(callback.mock.callCount(), 2);
  assert.equal(host.pending.size, 0);
  binding.destroy();
});

/** Preserve once-consumption and unsubscribe without per-frame acknowledgements. */
test('consumes local one-shot commands and unsubscribes', (context) => {
  const host = new Host();
  const binding = new FrameTaskBinding(host, host);
  const callback = context.mock.fn();
  binding.enqueueMainCommand(callback);
  host.notify();
  host.flush(0);
  assert.equal(callback.mock.callCount(), 1);
  assert.deepEqual(host.commands[1], { type: 'setMainFrameTasks', enabled: false, intervalFrames: 5 });
  host.notify();
  assert.equal(host.pending.size, 0);
  binding.destroy();
});

/** Preserve disposal's cancellation of native pending work and late notifications. */
test('cancels pending main work and ignores late signals after destroy', (context) => {
  const host = new Host();
  const binding = new FrameTaskBinding(host, host);
  const callback = context.mock.fn();
  binding.addMainTask(callback);
  host.notify();
  binding.destroy();
  host.notify();
  assert.equal(host.pending.size, 0);
  assert.equal(host.commands.length, 1);
  assert.equal(callback.mock.callCount(), 0);
});

/** Preserve positive cadence validation, change-only updates and last-task unsubscribe. */
test('changes cadence only through the configuration boundary', () => {
  const host = new Host();
  const binding = new FrameTaskBinding(host, host);
  assert.equal(binding.mainIntervalFrames, 5);
  assert.throws(() => {
    binding.mainIntervalFrames = 0;
  }, TypeError);
  binding.mainIntervalFrames = 10;
  assert.equal(host.commands.length, 0);
  const id = binding.addMainTask(() => {});
  assert.deepEqual(host.commands[0], { type: 'setMainFrameTasks', enabled: true, intervalFrames: 10 });
  binding.mainIntervalFrames = 5;
  binding.mainIntervalFrames = 5;
  assert.equal(host.commands.length, 2);
  assert.equal(binding.removeMainTask(id), true);
  assert.deepEqual(host.commands[2], { type: 'setMainFrameTasks', enabled: false, intervalFrames: 5 });
  binding.destroy();
});

/** Dedicated-channel lifetime replaces the old facade-graph handle; functions still cannot cross the wire. */
test('rejects closed handles and non-cloneable wire callbacks', () => {
  const host = new Host();
  const binding = new FrameTaskBinding(host, host);
  host.live = false;
  assert.throws(() => binding.addMainTask(() => {}), /destroyed/);
  assert.throws(() => structuredClone({ type: 'frameTasks', callback() {} }), { name: 'DataCloneError' });
  binding.destroy();
});

/** A real application callback can throw; consumption and unsubscription must still complete. */
test('reports a main command error and still retires its callback', () => {
  const host = new Host();
  const binding = new FrameTaskBinding(host, host);
  binding.enqueueMainCommand(() => {
    throw new Error('main task failed');
  });
  host.notify();
  host.flush(0);
  assert.equal(host.errors[0]?.message, 'main task failed');
  assert.deepEqual(host.commands[1], { type: 'setMainFrameTasks', enabled: false, intervalFrames: 5 });
  assert.equal(host.pending.size, 0);
  binding.destroy();
});

/** An asynchronous remote subscription failure must not strand local callbacks or get swallowed. */
test('reports rejected subscription and releases local work', async (context) => {
  const host = new Host();
  context.mock.method(host, 'sendTaskOperation', async () => {
    throw new Error('channel rejected subscription');
  });
  const binding = new FrameTaskBinding(host, host);
  const callback = context.mock.fn();
  binding.addMainTask(callback);
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  host.notify();
  assert.equal(host.pending.size, 0);
  assert.equal(host.errors[0]?.message, 'channel rejected subscription');
  assert.equal(callback.mock.callCount(), 0);
  binding.destroy();
});
