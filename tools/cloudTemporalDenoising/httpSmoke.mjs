import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createSnapshotServer } from '../cloudShadowStability/createSnapshotServer.mjs';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Check actual host responses without opening a browser or consuming a native budget. */
async function main() {
  const config = JSON.parse(
    await readFile(process.argv[2] ?? 'tools/cloudTemporalDenoising/config.json', 'utf8')
  );
  const pointer = JSON.parse(await readFile(config.taskDirectory + '/latestPreparation.json', 'utf8'));
  const bytes = await readFile(pointer.path);
  assert.equal(sha256(bytes), pointer.sha256);
  const manifest = JSON.parse(bytes);
  const errors = [];
  const server = createSnapshotServer(manifest, (error) => errors.push(error.message));
  const rows = [];
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    for (const row of [...manifest.sources.filter((item) => item.route), ...manifest.assets]) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + row.route);
      const content = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get('content-type');
      const expectedType = row.route.endsWith('/')
        ? 'text/html; charset=utf-8'
        : row.route.endsWith('.js')
          ? 'text/javascript'
          : row.route.endsWith('.png')
            ? 'image/png'
            : 'application/octet-stream';
      assert.equal(response.status, 200, row.route);
      assert.equal(contentType, expectedType, row.route);
      assert.equal(sha256(content), row.sha256, row.route);
      rows.push({
        route: row.route,
        status: response.status,
        contentType,
        sha256: sha256(content),
        bytes: content.length,
      });
    }
    assert.deepEqual(errors, []);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  const result = {
    checkedAt: new Date().toISOString(),
    manifest: pointer,
    status: 'passed',
    rows,
    errors,
    browserStarted: false,
  };
  await writeFile(config.taskDirectory + '/httpSmoke.json', JSON.stringify(result, null, 2) + '\n');
  console.log(
    JSON.stringify({
      status: result.status,
      routes: rows.length,
      html: rows.filter((row) => row.contentType.startsWith('text/html')).map((row) => row.route),
      browserStarted: false,
    })
  );
}

await main();
