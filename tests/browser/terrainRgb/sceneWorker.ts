import { Cartographic } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import type { QuadtreeTile } from '../../../src/render/features/globe/QuadtreeTile.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';

const scope = self as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
/** Inspect actual production owners at explicit functional checkpoints; no substitute renderer or extra frame driver. */
function _observe(action: string): unknown {
  const owner = runtime as unknown as {
    _globe?: GlobeSurface;
    _backend: WebGPUBackend;
    _resources: ResourceClient;
  };
  const globe = owner._globe;
  const shared = (globe as unknown as { _indices: GPUBuffer } | undefined)?._indices;
  const rendered =
    (globe as unknown as { _selector: { rendered: QuadtreeTile<EllipsoidSurfaceTile>[] } } | undefined)
      ?._selector.rendered ?? [];
  return {
    action,
    height: globe?.getHeight(Cartographic.fromDegrees(11.4, 47.3)),
    globe: globe?.snapshot(),
    gpu: { buffers: owner._backend.bufferCount, textures: owner._backend.textureCount },
    adapter: {
      vendor: owner._backend.adapterInfo.vendor,
      description: owner._backend.adapterInfo.description,
    },
    requests: owner._resources.diagnostics,
    tiles: rendered.map((tile) => {
      const data = tile.data!;
      const mesh = data.renderedMesh!;
      const publication = data.publication!;
      return {
        level: tile.level,
        x: tile.x,
        y: tile.y,
        kind: publication.kind,
        min: mesh.minimumHeight,
        max: mesh.maximumHeight,
        surfaceVertices: mesh.surfaceVertexCount,
        normalCount: mesh.normals?.length,
        sharedIndices: publication.draw!.command.indices === shared,
        normalBuffer: publication.normals !== undefined,
        drawNormal: publication.draw!.command.normals === publication.normals,
      };
    }),
  };
}
/** Keep the original message/runtime entry intact; the separate test-only observation port owns no product work. */
scope.onmessage = (event: MessageEvent): void => {
  if (event.data.type === 'connectTerrainProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = (message) => {
      try {
        port.postMessage({ id: message.data.id, result: _observe(message.data.action) });
      } catch (error) {
        port.postMessage({ id: message.data.id, error: String(error) });
      }
    };
    port.start();
  } else {
    void runtime.handleMessage(event.data);
  }
};
