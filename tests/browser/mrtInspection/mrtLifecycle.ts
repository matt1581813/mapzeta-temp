import { GBufferDebugStage } from '../../../src/render/features/gbufferDebug/GBufferDebugStage.js';
import type { MrtFixture } from './materialInspectionGate.js';
import type { GBufferSnapshot } from '../../../src/render/gpu/GBufferManager.js';
/**
 * @private Preserve actual owner counts instead of treating a resolved native Promise as successful publication.
 */
function _assert(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}
/** Test real reader-creation failure,late native cancellation and a pending resize rolled back to the current extent.
 * @param f Same active original material fixture.
 * @returns Three bounded ownership gates; existing pixels/resources must survive all failed candidates.
 * @throws Any leaked resource,stale native publication or failed restored draw.
 */
export async function testMrtLifecycle(f: MrtFixture): Promise<string[]> {
  const { backend, stage } = f;
  const preserved = stage.gBuffer.snapshot!;
  const resourceCount = backend.resources.resourceCount;
  const textures = backend.textureCount;
  const buffers = backend.bufferCount;
  const native = backend.createBindGroup.bind(backend);
  backend.createBindGroup = async (descriptor) => {
    const result = await native(descriptor);
    if (Array.from(descriptor.entries).length === 6) {
      throw new Error('MRT intentional display-reader failure');
    }
    return result;
  };
  let failed = false;
  try {
    await stage.prepare(83, 83);
  } catch {
    failed = true;
  } finally {
    backend.createBindGroup = native;
  }
  _assert(
    failed && stage.gBuffer.snapshot === preserved && stage.gBuffer.prepared === undefined,
    'Failed reader published partial MRT storage'
  );
  _assert(
    backend.resources.resourceCount === resourceCount &&
      backend.textureCount === textures &&
      backend.bufferCount === buffers,
    'Failed reader leaked parents'
  );
  await f.capture();
  const shadow = new GBufferDebugStage(backend, f.model);
  let resume!: () => void;
  let started!: () => void;
  const hold = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const nativeStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  backend.createBindGroup = async (descriptor) => {
    const group = await native(descriptor);
    if (Array.from(descriptor.entries).length === 6) {
      started();
      await hold;
    }
    return group;
  };
  const pending = shadow.prepare(80, 80);
  let cancelled = false;
  try {
    await nativeStarted;
    shadow.destroy();
    resume();
    try {
      await pending;
    } catch {
      cancelled = true;
    }
  } finally {
    resume();
    backend.createBindGroup = native;
    shadow.destroy();
  }
  _assert(
    cancelled && shadow.gBuffer.snapshot === undefined && shadow.gBuffer.prepared === undefined,
    'Cancelled native reader published'
  );
  _assert(
    backend.resources.resourceCount === resourceCount &&
      backend.textureCount === textures &&
      backend.bufferCount === buffers,
    'Late cancelled native reader leaked resources'
  );
  await f.capture();
  await stage.prepare(84, 84);
  _assert(
    stage.gBuffer.snapshot === preserved &&
      (stage.gBuffer.prepared as GBufferSnapshot | undefined)?.width === 84,
    'Pending resize was not retained independently'
  );
  await stage.prepare(preserved.width, preserved.height);
  _assert(
    stage.gBuffer.snapshot === preserved && stage.gBuffer.prepared === undefined,
    'Returning to current extent did not discard pending target'
  );
  _assert(
    backend.resources.resourceCount === resourceCount &&
      backend.textureCount === textures &&
      backend.bufferCount === buffers,
    'Discarded resize leaked a reader or target'
  );
  await f.capture();
  return [
    'native-reader-failure-keeps-published-group',
    'late-native-reader-cancel-releases-without-displacing-current',
    'pending-resize-back-to-current-retires-complete-candidate',
  ];
}
