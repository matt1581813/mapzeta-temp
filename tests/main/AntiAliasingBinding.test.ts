import test from 'node:test';
import assert from 'node:assert/strict';
import { AntiAliasingBinding } from '../../src/main/AntiAliasingBinding.js';
import type { AntiAliasingHost } from '../../src/main/AntiAliasingBinding.js';
import { AntiAliasingConfiguration } from '../../src/shared/postProcess/AntiAliasingConfiguration.js';
import type {
  AntiAliasingOptions,
  AntiAliasingSnapshot,
} from '../../src/shared/postProcess/AntiAliasingConfiguration.js';
import type { AntiAliasingState } from '../../src/shared/postProcess/AntiAliasingState.js';
import type { SceneOperation, SceneSnapshot } from '../../src/shared/protocol/SceneProtocol.js';

/**
 * @private Native transport-only double;all normalization,staging,feedback and rollback use the production binding.
 */
class Host implements AntiAliasingHost {
  readonly requests: {
    operation: Extract<SceneOperation, { type: 'configureAntiAliasing' | 'resetAntiAliasingHistory' }>;
    resolve: (value: Pick<SceneSnapshot, 'antiAliasing'>) => void;
    reject: (error: Error) => void;
  }[] = [];
  /** This port stays live for explicit test-controlled receipts. */
  requireLive(): void {}
  /** Capture actual clone-safe operations and defer only the external Worker acknowledgement. */
  request(
    operation: Extract<SceneOperation, { type: 'configureAntiAliasing' | 'resetAntiAliasingHistory' }>
  ): Promise<Pick<SceneSnapshot, 'antiAliasing'>> {
    return new Promise((resolve, reject) => {
      this.requests.push({ operation: structuredClone(operation), resolve, reject });
    });
  }
}
/**
 * @private Construct validated external state data;the test does not reproduce product revision/staging algorithms.
 */
function _state(
  revision: number,
  value: AntiAliasingOptions,
  status: AntiAliasingState['status'] = 'ready',
  activeValue: AntiAliasingOptions = value,
  activeRevision = revision
): AntiAliasingState {
  return {
    revision,
    requested: AntiAliasingConfiguration.normalize(value),
    status,
    activeRevision,
    active: AntiAliasingConfiguration.normalize(activeValue),
    error: status === 'failed' ? 'native candidate failed' : undefined,
  };
}

/** Original facade spec:old Off/TAA receipts cannot mark a newer request ready;duplicate Off changes send no command. */
test('original AA facade keeps newer requests pending through older Worker feedback', async () => {
  const host = new Host();
  const binding = new AntiAliasingBinding(host);
  const first = binding.update({ mode: 'taa' });
  assert.equal(binding.state.revision, 1);
  assert.equal(binding.state.status, 'preparing');
  assert.equal(binding.applyFeedback(_state(0, { mode: 'off' }, 'disabled')), false);
  assert.equal(binding.state.status, 'preparing');
  binding.applyFeedback(_state(1, { mode: 'taa' }));
  assert.equal(binding.state.active!.mode, 'taa');
  host.requests[0]!.resolve({ antiAliasing: _state(1, { mode: 'taa' }) });
  await first;
  const second = binding.update({ mode: 'off' });
  binding.applyFeedback(_state(1, { mode: 'taa' }));
  assert.equal(binding.state.revision, 2);
  assert.equal(binding.state.status, 'preparing');
  const duplicate = binding.update({ mode: 'off' });
  assert.equal(host.requests.length, 2);
  host.requests[1]!.resolve({ antiAliasing: _state(2, { mode: 'off' }, 'disabled') });
  await second;
  await duplicate;
  assert.equal(binding.state.status, 'disabled');
});

/** Original facade initialization spec:all four non-default Off controls start at the Worker's real revision1. */
test('original AA facade aligns every non-default Off initialization revision', async () => {
  for (const initial of [
    { currentFrameWeight: 0.1 },
    { historyClampGamma: 2 },
    { depthRelativeTolerance: 0.02 },
    { depthAbsoluteTolerance: 0.1 },
  ]) {
    const host = new Host();
    const snapshot = _state(1, initial, 'preparing', { mode: 'off' }, 0);
    const binding = new AntiAliasingBinding(host, snapshot);
    assert.equal(binding.state.revision, 1);
    assert.equal(binding.state.status, 'preparing');
    const pending = binding.update({ mode: 'taa' });
    assert.equal(binding.state.revision, 2);
    binding.applyFeedback(_state(1, initial, 'disabled'));
    assert.equal(binding.state.status, 'preparing');
    const next = { ...initial, mode: 'taa' as const };
    binding.applyFeedback(_state(2, next));
    assert.equal(binding.state.active!.mode, 'taa');
    host.requests[0]!.resolve({ antiAliasing: _state(2, next) });
    await pending;
    assert.equal(host.requests.length, 1);
  }
});

/** An older valid receipt remains a rollback base if a newer external command is actually rejected. */
test('AA binding rolls a rejected latest command back to received authoritative state', async () => {
  const host = new Host();
  const binding = new AntiAliasingBinding(host);
  const first = binding.update({ mode: 'taa' });
  const second = binding.update({ mode: 'off' });
  host.requests[0]!.resolve({ antiAliasing: _state(1, { mode: 'taa' }) });
  await first;
  assert.equal(binding.state.status, 'preparing');
  host.requests[1]!.reject(new Error('External command rejected'));
  await assert.rejects(second, /External command/);
  assert.equal(binding.configuration.mode, 'taa');
  assert.equal(binding.state.status, 'ready');
  assert.equal(binding.state.revision, 1);
});

/** An explicit retry of an actually failed same-valued request must reach the Worker without inventing another config revision. */
test('AA binding retries a failed request and stages consecutive patches by issue order', async () => {
  const host = new Host();
  const failed = _state(1, { mode: 'taa' }, 'failed', { mode: 'off' }, 0);
  const binding = new AntiAliasingBinding(host, failed);
  const retry = binding.update({ mode: 'taa' });
  assert.equal(binding.state.status, 'preparing');
  assert.equal(binding.state.revision, 1);
  host.requests[0]!.resolve({ antiAliasing: _state(1, { mode: 'taa' }) });
  await retry;
  const first = binding.update({ historyClampGamma: 2 });
  const second = binding.update({ currentFrameWeight: 0.1 });
  const request = host.requests[2]!.operation;
  assert.equal(request.type, 'configureAntiAliasing');
  if (request.type === 'configureAntiAliasing') {
    assert.equal(request.configuration.historyClampGamma, 2);
    assert.equal(request.configuration.currentFrameWeight, 0.1);
  }
  host.requests[1]!.resolve({ antiAliasing: _state(2, { mode: 'taa', historyClampGamma: 2 }) });
  await first;
  assert.equal(binding.state.status, 'preparing');
  host.requests[2]!.resolve({
    antiAliasing: _state(3, { mode: 'taa', historyClampGamma: 2, currentFrameWeight: 0.1 }),
  });
  await second;
  assert.equal(Object.isFrozen(binding.configuration), true);
  assert.equal(Object.isFrozen(binding.state), true);
});

/** Raw state decoding is outside this class;main public input is admitted before it can mutate or post. */
test('AA binding rejects invalid public values and sends explicit reset only', async () => {
  const host = new Host();
  const binding = new AntiAliasingBinding(host);
  await assert.rejects(binding.update({ currentFrameWeight: 0 }));
  assert.equal(host.requests.length, 0);
  const reset = binding.resetHistory();
  assert.equal(host.requests[0]!.operation.type, 'resetAntiAliasingHistory');
  host.requests[0]!.resolve({});
  await reset;
  assert.equal(binding.configuration.mode, 'off');
});
