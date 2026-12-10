import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const example = dirname(fileURLToPath(import.meta.url));
const project = resolve(example, '../..');
const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.json', 'application/json'],
  ['.wasm', 'application/wasm'],
]);

async function main() {
  if (!process.argv[2])
    throw Error('Usage: node examples/chinaZunOcclusion/serve.mjs <tiles directory> [port]');
  const tiles = resolve(process.argv[2]);
  await stat(resolve(tiles, 'manifest.json'));
  const fixed = new Map([
    ['/', resolve(example, 'index.html')],
    ['/example/main.js', resolve(example, 'main.js')],
    ['/example/hud.js', resolve(example, 'hud.js')],
    ['/decoder.mjs', resolve(project, 'src/resource/codecs/meshopt/meshopt_decoder.mjs')],
  ]);
  const server = createServer(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      const root = /^\/(?:mapzeta\.js$|workers\/|chunks\/|assets\/)/.test(path)
        ? resolve(project, 'dist')
        : tiles;
      let file = fixed.get(path);
      if (!file) {
        file = resolve(root, '.' + path);
        const key = relative(root, file);
        if (key === '..' || key.startsWith('..' + sep) || isAbsolute(key)) {
          response.writeHead(403).end();
          return;
        }
      }
      const info = await stat(file);
      if (!info.isFile()) {
        response.writeHead(404).end();
        return;
      }
      const headers = {
        'Content-Type': types.get(extname(file)) ?? 'application/octet-stream',
        'Accept-Ranges': 'bytes',
      };
      let start = 0,
        end = info.size - 1;
      const range = request.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (m) {
          start = m[1] ? Number(m[1]) : Math.max(0, info.size - Number(m[2]));
          if (m[1] && m[2]) end = Math.min(end, Number(m[2]));
        }
        if (!m || (!m[1] && !m[2]) || start > end) {
          response.writeHead(416, { 'Content-Range': 'bytes */' + info.size }).end();
          return;
        }
        headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + info.size;
      }
      headers['Content-Length'] = end - start + 1;
      response.writeHead(range ? 206 : 200, headers);
      if (request.method === 'HEAD' || info.size === 0) {
        response.end();
        return;
      }
      const stream = createReadStream(file, { start, end });
      response.on('close', () => stream.destroy());
      stream.on('error', (error) => response.destroy(error)).pipe(response);
    } catch (error) {
      response
        .writeHead(
          error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 404 : error instanceof URIError ? 400 : 500
        )
        .end();
    }
  });
  server.listen(Number(process.argv[3] ?? 0), '127.0.0.1', () =>
    console.log('http://127.0.0.1:' + server.address().port + '/')
  );
}
await main();
