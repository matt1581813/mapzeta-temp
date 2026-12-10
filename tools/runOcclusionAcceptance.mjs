import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { readProjectConfig } from './projectTools.mjs';

const config = await readProjectConfig('tools/projectConfig.json');
const { outputFiles } = await build({
  entryPoints: ['tests/browser/occlusion/worker.ts'],
  bundle: true,
  format: 'esm',
  loader: { '.wgsl': 'text' },
  write: false,
});
const server = createServer((req, res) => {
  if (req.url === '/worker.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(outputFiles[0].contents);
  } else {
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><title>Occlusion acceptance</title>');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  const browser = await chromium.launch({
    executablePath: config.tests.browserExecutable,
    headless: true,
    args: ['--force-high-performance-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    const report = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const worker = new Worker('/worker.js', { type: 'module' });
          const timeout = setTimeout(() => {
            worker.terminate();
            reject(Error('Occlusion worker timed out'));
          }, 30000);
          worker.onerror = (e) => {
            clearTimeout(timeout);
            worker.terminate();
            reject(Error(e.message));
          };
          worker.onmessage = ({ data }) => {
            clearTimeout(timeout);
            worker.terminate();
            data.error ? reject(Error(data.error)) : resolve(data.result);
          };
          worker.postMessage('run');
        })
    );
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
} finally {
  server.close();
}
