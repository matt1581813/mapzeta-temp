import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameTransaction } from '../../src/render/pipeline/FrameTransaction.js';
import type { FrameTransactionBackend } from '../../src/render/pipeline/FrameTransaction.js';

type Fault = 'begin' | 'upload' | 'submit' | 'afterSubmit' | 'discard' | 'uniformEnd' | 'textureEnd';

/** External native/owner effects only; the real production transaction decides all ordering and outcomes. */
class Backend implements FrameTransactionBackend {
  frameSubmissionSerial = 4;
  readonly events: string[] = [];
  readonly faults: Partial<Record<Fault, Error>> = {};
  omitSubmit = false;
  /** Model native encoder creation without reimplementing the production transaction. */
  beginNativeFrame(): GPUCommandEncoder {
    this.events.push('native.begin');
    return {} as GPUCommandEncoder;
  }
  /** Native submission serial changes only after acceptance, before optional diagnostics can fail. */
  endNativeFrame(): void {
    if (this.faults.submit) {
      throw this.faults.submit;
    }
    if (this.omitSubmit) {
      return;
    }
    this.events.push('submit');
    this.frameSubmissionSerial++;
    if (this.faults.afterSubmit) {
      throw this.faults.afterSubmit;
    }
  }
  /** Model dropping the native encoder, including the original deliberate discard failure. */
  abortNativeFrame(): void {
    if (this.faults.discard) {
      throw this.faults.discard;
    }
    this.events.push('discard');
  }
  /** Model a real page owner's begin boundary. */
  beginUniformFrame(): void {
    if (this.faults.begin) {
      throw this.faults.begin;
    }
    this.events.push('uniform.begin');
  }
  /** Model only the physical upload boundary. */
  flushUniformPages(): { calls: number; bytes: number } {
    if (this.faults.upload) {
      throw this.faults.upload;
    }
    this.events.push('uniform.flush');
    return { calls: 0, bytes: 0 };
  }
  /** Expose independent page settlement and its failure to the real transaction. */
  endUniformFrame(submitted: boolean): void {
    this.events.push(`uniform.end.${submitted}`);
    if (this.faults.uniformEnd) {
      throw this.faults.uniformEnd;
    }
  }
  /** Model texture-owner encoder borrowing. */
  beginTextureFrame(): void {
    this.events.push('texture.begin');
  }
  /** Expose independent native texture retirement, even if page settlement failed. */
  endTextureFrame(): void {
    this.events.push('texture.end');
    if (this.faults.textureEnd) {
      throw this.faults.textureEnd;
    }
  }
}

/** Original transaction case 7: one upload before the sole submission, then independent owner settlement. */
test('uploads before one accepted submit and settles afterward', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  frame.begin();
  frame.end();
  assert.deepEqual(backend.events, [
    'native.begin',
    'texture.begin',
    'uniform.begin',
    'uniform.flush',
    'submit',
    'uniform.end.true',
    'texture.end',
  ]);
  assert.equal(backend.frameSubmissionSerial, 5);
  assert.equal(frame.active, false);
});
/** Original case 8: no resources can recycle before the failed frame's encoder is discarded. */
test('discards before recycling on pre-submit upload failure', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  backend.faults.upload = new Error('upload failure');
  frame.begin();
  assert.throws(() => frame.end(), /upload failure/);
  assert.deepEqual(backend.events.slice(3), ['discard', 'uniform.end.false', 'texture.end']);
  assert.equal(backend.frameSubmissionSerial, 4);
  assert.equal(frame.active, false);
});
/** Original case 9: a post-submit diagnostic cannot turn accepted native work into an aborted uniform version. */
test('preserves accepted submission after a diagnostic throws', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  backend.faults.afterSubmit = new Error('post-submit diagnostic');
  frame.begin();
  assert.throws(() => frame.end(), /post-submit diagnostic/);
  assert.deepEqual(backend.events.slice(-3), ['discard', 'uniform.end.true', 'texture.end']);
  assert.equal(frame.active, false);
});
/** Original case 10: a native end that did not increment the acceptance serial is discarded. */
test('treats a frame without an accepted submit as discarded', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  backend.omitSubmit = true;
  frame.begin();
  frame.end();
  assert.deepEqual(backend.events.slice(-3), ['discard', 'uniform.end.false', 'texture.end']);
  assert.equal(frame.active, false);
});
/** Original case 11: failure of one owner must not prevent an independent owner's actual cleanup. */
test('settles textures even when uniform settlement fails', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  backend.faults.uniformEnd = new Error('uniform settlement');
  frame.begin();
  assert.throws(() => frame.end(), /uniform settlement/);
  assert.equal(backend.events.at(-1), 'texture.end');
  assert.equal(frame.active, false);
});
/** Original case 12: cleanup completes while retaining the first concrete failure. */
test('preserves the first failure while settling both owners', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  const first = new Error('first failure');
  backend.faults.upload = first;
  backend.faults.uniformEnd = new Error('second failure');
  backend.faults.textureEnd = new Error('third failure');
  frame.begin();
  assert.throws(() => frame.end(), first);
  assert.equal(backend.events.at(-1), 'texture.end');
  assert.equal(frame.active, false);
});
/** Original case 13 deliberately leaves the ledger open if the native discard itself fails. */
test('does not recycle resources when native discard fails', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  backend.faults.discard = new Error('discard failure');
  frame.begin();
  assert.throws(() => frame.abort(), /discard failure/);
  assert.equal(
    backend.events.some((event) => event.startsWith('uniform.end')),
    false
  );
  assert.equal(backend.events.includes('texture.end'), false);
  assert.equal(frame.active, true);
  delete backend.faults.discard;
  frame.abort();
  assert.equal(frame.active, false);
});
/** Original case 14: failed page initialization discards the native frame and releases an already-opened texture borrow. */
test('discards the native encoder when page transaction initialization fails', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  backend.faults.begin = new Error('begin failure');
  assert.throws(() => frame.begin(), /begin failure/);
  assert.deepEqual(backend.events, ['native.begin', 'texture.begin', 'discard', 'texture.end']);
  assert.equal(frame.active, false);
});
/** Original case 15 uses the actual acceptance serial on an explicit abort. */
test('keeps actual submitted state on explicit abort', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  frame.begin();
  backend.frameSubmissionSerial++;
  frame.abort();
  assert.deepEqual(backend.events.slice(-3), ['discard', 'uniform.end.true', 'texture.end']);
});
/** New owner API must prevent overlapping native encoders without destroying the first frame's ledger. */
test('rejects overlapping and unmatched transactions', () => {
  const backend = new Backend();
  const frame = new FrameTransaction(backend);
  assert.throws(() => frame.end(), /active/);
  assert.throws(() => frame.abort(), /active/);
  frame.begin();
  assert.throws(() => frame.begin(), /already active/);
  frame.abort();
  assert.equal(backend.events.filter((event) => event === 'native.begin').length, 1);
});
