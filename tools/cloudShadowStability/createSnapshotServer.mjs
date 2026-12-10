import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Serve only frozen task routes; callers own listen/close and receive actual read/hash errors.
 * @param manifest Prepared sources with route/archive/SHA and retained assets with route/path/SHA.
 * @param onError Error observer used by the bounded native report.
 * @returns An unstarted HTTP server; HTML MIME is tied to the two real page routes.
 */
export function createSnapshotServer(manifest, onError) {
  const routes = new Map(
    [...manifest.sources.filter((row) => row.route), ...manifest.assets].map((row) => [row.route, row])
  );
  return createServer(async (request, response) => {
    try {
      const route = new URL(request.url, 'http://127.0.0.1').pathname;
      const row = routes.get(route);
      if (!row) {
        response.writeHead(404);
        response.end();
        return;
      }
      const bytes = await readFile(row.archive ?? row.path);
      if (sha256(bytes) !== row.sha256) throw new Error('HTTP input changed: ' + route);
      const html = route === '/baseline/' || route === '/candidate/';
      response.writeHead(200, {
        'content-type': html
          ? 'text/html; charset=utf-8'
          : route.endsWith('.js')
            ? 'text/javascript'
            : route.endsWith('.png')
              ? 'image/png'
              : 'application/octet-stream',
      });
      response.end(bytes);
    } catch (error) {
      onError(error);
      response.writeHead(500);
      response.end();
    }
  });
}
