/// <reference lib="webworker" />
import { GltfAsset } from '../../../src/resource/loaders/GltfAsset.js';
const scope = self as DedicatedWorkerGlobalScope;
/** Parse real HTTP JSON/GLB inputs in a Worker and transfer product-created numeric geometry. */
scope.onmessage = async (event: MessageEvent<{ url: string }>) => {
  try {
    const response = await fetch(event.data.url);
    if (!response.ok) {
      throw new Error('Fixture HTTP failed');
    }
    const input = await response.arrayBuffer();
    const parsed = GltfAsset.parse(input);
    const external: (ArrayBuffer | undefined)[] = [];
    for (const uri of parsed.bufferUris) {
      external.push(
        uri !== undefined && !uri.startsWith('data:')
          ? await (await fetch(new URL(uri, event.data.url))).arrayBuffer()
          : undefined
      );
    }
    const asset = parsed.prepare(external);
    const transfers = new Set<ArrayBuffer>();
    for (const geometry of asset.geometries) {
      transfers.add(geometry.positions.buffer as ArrayBuffer);
      transfers.add(geometry.indices.buffer as ArrayBuffer);
    }
    for (const draw of asset.draws) {
      transfers.add(draw.matrix.buffer as ArrayBuffer);
    }
    scope.postMessage({ type: 'result', asset }, [...transfers]);
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
