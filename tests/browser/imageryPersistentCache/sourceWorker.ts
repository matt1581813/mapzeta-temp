/// <reference types="@webgpu/types" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readImageRequest } from '../../../src/shared/data/ResourceRequest.js';
import { SourceImageCache } from '../../../src/render/globe/imagery/SourceImageCache.js';

interface Scope {
  onmessage: ((event: MessageEvent<{ origin: string; partition: string }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as Scope;
/**
 * @private Assert actual native-owner facts; no result is fabricated.
 */
function _check(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}
/**
 * @private Read actual decoder pixels, without replacing any rendering/selection implementation.
 */
function _pixel(image: ImageBitmap): number[] {
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext('2d')!;
  context.drawImage(image, 0, 0);
  return Array.from(context.getImageData(0, 0, 1, 1).data);
}

/** Exercise real HTTP/IDB/Blob/bitmap borrowing with one native and one publication slot.
 * @param origin Actual PNG HTTP service.
 * @param partition Isolated retained test namespace.
 * @returns Native decode, cache fence, retry, cancellation and zero-ownership evidence. This is not ordinary Viewer or GPU performance acceptance.
 * @throws Native startup/connection failure before the retained result boundary.
 */
async function run(origin: string, partition: string): Promise<unknown> {
  const resource = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const opening = ResourceClient.connect(channel.port1, { publication: { maxPending: 1 } });
  resource.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await opening;
  const cache = await client.openCache({
    applicationId: 'source-image-cache-acceptance',
    partitionId: partition,
  });
  const evidence: Record<string, unknown> = {};
  let source: SourceImageCache | undefined;
  let releaseNative: (() => void) | undefined;
  const originalDecode = globalThis.createImageBitmap;
  try {
    await cache.configure({ enabled: true, ttlMs: 3600000, maxBytes: 8388608, maxEntries: 64 });
    await cache.registerSource({ sourceId: 'map', authPartition: 'public', contentRevision: '1' });
    const binding = cache.createSourceBinding('map');
    const prepared = readImageRequest({ url: origin + '/red.png', cache: 'no-store' });
    source = new SourceImageCache(client, binding);
    const first = await source.requestImage(prepared.request, prepared.bitmap, 0).promise;
    const cold = source.takeBytes(first)!;
    _check(cache.diagnostics.leases === 1, 'Decoded tracked bytes must still own their native receipt.');
    evidence.coldPixel = _pixel(first);
    _check((await cache.getStats()).writes === 0, 'Decoding alone must not accept image bytes.');
    _check(await cold.current(), 'Fresh bytes must pass the actual native fence.');
    cold.accept();
    cold.release();
    first.close();
    const initial = await cache.getStats();
    _check(initial.writes === 1, 'Accepted bytes must reach native persistent storage.');
    evidence.coldStats = initial;
    source.destroy();
    source = new SourceImageCache(client, binding);
    const second = await source.requestImage(prepared.request, prepared.bitmap, 0).promise;
    const hit = source.takeBytes(second)!;
    evidence.hitPixel = _pixel(second);
    _check(await hit.current(), 'A real disk hit must retain valid byte ownership.');
    hit.release();
    second.close();
    const afterHit = await cache.getStats();
    _check(afterHit.hits > initial.hits, 'New source consumer must read the original persistent store.');
    evidence.hitStats = afterHit;
    const staleImage = await source.requestImage(prepared.request, prepared.bitmap, 0).promise;
    const stale = source.takeBytes(staleImage)!;
    await cache.clear({ sourceId: 'map' });
    _check(!(await stale.current()), 'Physical clear must fence an already decoded borrowed image.');
    stale.release();
    staleImage.close();
    evidence.staleStats = await cache.getStats();
    const retry = readImageRequest({ url: origin + '/retry.png', cache: 'no-store' });
    const recovered = await source.requestImage(retry.request, retry.bitmap, 0, {
      retryAttempts: 1,
      retryCallback: () => true,
    }).promise;
    const recoveredBytes = source.takeBytes(recovered)!;
    evidence.retryPixel = _pixel(recovered);
    _check(await recoveredBytes.current(), 'Replacement bytes after actual corrupt decode must be current.');
    recoveredBytes.accept();
    recoveredBytes.release();
    recovered.close();
    evidence.retryStats = await cache.getStats();
    // Hold the completion of a genuinely created native bitmap; cancellation must retire ownership before that completion is delivered.
    let made: ImageBitmap | undefined;
    let began: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    globalThis.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => {
      made = await (
        originalDecode as (...values: Parameters<typeof createImageBitmap>) => Promise<ImageBitmap>
      )(...args);
      began!();
      await new Promise<void>((resolve) => {
        releaseNative = resolve;
      });
      return made;
    }) as typeof createImageBitmap;
    const cancellation = readImageRequest({ url: origin + '/cancel.png', cache: 'no-store' });
    const operation = source.requestImage(cancellation.request, cancellation.bitmap, 0);
    await started;
    operation.cancel();
    let aborted = false;
    try {
      await operation.promise;
    } catch (error) {
      aborted = (error as Error).name === 'AbortError';
    }
    _check(aborted, 'Source cancellation must reject while native completion is withheld.');
    _check(cache.diagnostics.leases === 0, 'Cancelled decode must release borrowed bytes immediately.');
    _check(
      client.diagnostics.localInFlight === 1,
      'Actual decoder credit must wait for its native completion.'
    );
    evidence.cancelledBeforeNative = {
      leases: cache.diagnostics.leases,
      localInFlight: client.diagnostics.localInFlight,
    };
    releaseNative!();
    releaseNative = undefined;
    // Native decoder continuation is driven by its own Promise; a short cache control await provides an independent real task boundary.
    await cache.getStats();
    _check(
      client.diagnostics.localInFlight === 0 && made!.width === 0,
      'Real late bitmap must close and native work must settle.'
    );
    source.destroy();
    await cache.destroy();
    const resources = client.diagnostics;
    evidence.end = { cache: cache.diagnostics, resources, lateBitmapWidth: made!.width };
    for (const value of [
      resources.pending,
      resources.remoteInFlight,
      resources.localInFlight,
      resources.ownedRequests,
      resources.admissionOutstanding,
      cache.diagnostics.leases,
      cache.diagnostics.owners,
    ]) {
      _check(value === 0, 'Actual source/cache/publication ownership must reach zero.');
    }
    return { status: 'passed', evidence };
  } catch (error) {
    return {
      status: 'failed',
      failure: error instanceof Error ? error.stack : String(error),
      evidence,
      cache: cache.diagnostics,
      resources: client.diagnostics,
    };
  } finally {
    globalThis.createImageBitmap = originalDecode;
    releaseNative?.();
    source?.destroy();
    await cache.destroy();
    client.destroy();
    resource.terminate();
  }
}
/** One dedicated source-consumption test; no Scene or frame surrogate is involved. */
scope.onmessage = async (event) => {
  try {
    scope.postMessage(await run(event.data.origin, event.data.partition));
  } catch (error) {
    scope.postMessage({ status: 'failed', failure: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
