import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Read an existing source-bound artifact; do not rebuild or replace formal Workers. */
async function _readManifest(pointerPath) {
  const pointer = JSON.parse(await readFile(pointerPath, 'utf8'));
  const bytes = await readFile(pointer.path);
  if (sha256(bytes) !== pointer.sha256) throw new Error('Changed manifest: ' + pointer.path);
  return JSON.parse(bytes);
}

async function main() {
  const config = JSON.parse(await readFile('tools/cloudReview/config.json', 'utf8'));
  const build = await _readManifest(config.buildPointer);
  const preparation = await _readManifest(config.preparationPointer);
  const routes = new Map();
  for (const row of build.outputs) {
    const route = '/review/dist/' + row.path.slice(config.buildRoot.length);
    const bytes = await readFile(row.archive);
    if (sha256(bytes) !== row.sha256) throw new Error('Changed ordinary artifact: ' + row.path);
    routes.set(route, { path: row.archive, sha256: row.sha256, mime: 'text/javascript' });
  }
  for (const row of preparation.assets) {
    routes.set(row.route, { path: row.path, sha256: row.sha256, mime: row.route.endsWith('.png') ? 'image/png' : 'application/octet-stream' });
  }
  routes.set('/', { path: 'examples/cloudReview/index.html', mime: 'text/html; charset=utf-8' });
  routes.set('/review/main.js', { path: 'examples/cloudReview/main.js', mime: 'text/javascript' });
  routes.set('/review/capture.js', { path: 'examples/cloudReview/capture.js', mime: 'text/javascript' });
  routes.set('/review/scenarios.json', { path: 'examples/cloudReview/scenarios.json', mime: 'application/json' });
  routes.set('/review/workerMotion.js', { path: 'examples/cloudReview/workerMotion.js', mime: 'text/javascript' });
  const captures = '.ai/subagents_tasks/2026-11-17/cloud-history-convergence/visualCaptures';
  await mkdir(captures, { recursive: true });
  if (process.argv.includes('--motion-candidate')) {
    const candidateArgument = process.argv.find((argument) => argument.startsWith('--motion-config='));
    const configuration = JSON.parse(await readFile(candidateArgument?.slice('--motion-config='.length) ?? 'tools/cloudReview/motionReconstructionReviewConfig.json', 'utf8'));
    const candidate = JSON.parse(await readFile(configuration.evidence + '/candidateBuild.json', 'utf8'));
    for (const row of candidate.outputs) {
      routes.set('/motion/dist/' + row.path.slice(candidate.config.output.length + 1), { path: row.path, sha256: row.sha256, mime: 'text/javascript' });
    }
    const html = (await readFile('examples/cloudReview/index.html', 'utf8'))
      .replace('/review/main.js', '/motion/main.js').replace('去噪与去重复候选版', '移动重建修正 · 待视频审核');
    const main = (await readFile('examples/cloudReview/main.js', 'utf8')).replace('/review/dist/mapzeta.js', '/motion/dist/mapzeta.js');
    routes.set('/motion/', { text: html, mime: 'text/html; charset=utf-8' });
    routes.set('/motion/main.js', { text: main, mime: 'text/javascript' });
  }
  if (process.argv.includes('--grid-candidate')) {
    const candidate = JSON.parse(await readFile('.ai/subagents_tasks/2026-11-17/cloud-history-convergence/ordinaryHistoryGrid/candidateBuild.json', 'utf8'));
    for (const row of candidate.outputs) {
      routes.set('/grid/dist/' + row.path.slice(candidate.config.output.length + 1), { path: row.path, sha256: row.sha256, mime: 'text/javascript' });
    }
    const html = (await readFile('examples/cloudReview/index.html', 'utf8'))
      .replace('/review/main.js', '/grid/main.js').replace('去噪与去重复候选版', '历史坐标与积累修正 · 未验收');
    const main = (await readFile('examples/cloudReview/main.js', 'utf8')).replace('/review/dist/mapzeta.js', '/grid/dist/mapzeta.js');
    routes.set('/grid/', { text: html, mime: 'text/html; charset=utf-8' });
    routes.set('/grid/main.js', { text: main, mime: 'text/javascript' });
  }
  if (process.argv.includes('--history-candidate')) {
    const candidate = JSON.parse(await readFile('.ai/subagents_tasks/2026-11-17/cloud-history-convergence/ordinaryCandidate/candidateBuild.json', 'utf8'));
    for (const row of candidate.outputs) {
      routes.set('/history/dist/' + row.path.slice(candidate.config.output.length + 1), { path: row.path, sha256: row.sha256, mime: 'text/javascript' });
    }
    const html = (await readFile('examples/cloudReview/index.html', 'utf8'))
      .replace('/review/main.js', '/history/main.js').replace('去噪与去重复候选版', '历史积累修正对照版');
    const main = (await readFile('examples/cloudReview/main.js', 'utf8')).replace('/review/dist/mapzeta.js', '/history/dist/mapzeta.js');
    routes.set('/history/', { text: html, mime: 'text/html; charset=utf-8' });
    routes.set('/history/main.js', { text: main, mime: 'text/javascript' });
  }
  // Explicit optional candidate, preserving the original review URL and bytes.
  if (process.argv.includes('--uv-candidate')) {
    const candidate = JSON.parse(await readFile('.ai/subagents_tasks/2026-11-17/cloud-visual-defects/candidateBuild.json', 'utf8'));
    for (const row of candidate.outputs) {
      routes.set('/uv/dist/' + row.path.slice(candidate.config.output.length + 1), { path: row.path, sha256: row.sha256, mime: 'text/javascript' });
    }
    const html = (await readFile('examples/cloudReview/index.html', 'utf8'))
      .replace('/review/main.js', '/uv/main.js').replace('去噪与去重复候选版', '坐标精度修正对照版');
    const main = (await readFile('examples/cloudReview/main.js', 'utf8')).replace('/review/dist/mapzeta.js', '/uv/dist/mapzeta.js');
    routes.set('/uv/', { text: html, mime: 'text/html; charset=utf-8' });
    routes.set('/uv/main.js', { text: main, mime: 'text/javascript' });
  }
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'POST' && /^\/capture\/(baseline|grid|uv|motion)-[0-9]+-(static\.png|recovered\.png|motion\.webm|metadata\.json)$/.test(request.url)) {
        const length = Number(request.headers['content-length']);
        if (!Number.isInteger(length) || length < 1 || length > 32 * 1024 * 1024) {
          response.writeHead(413); response.end(); return;
        }
        await pipeline(request, createWriteStream(captures + '/' + request.url.slice('/capture/'.length), { flags: 'wx' }));
        response.end('saved'); return;
      }
      const row = routes.get(new URL(request.url, 'http://127.0.0.1').pathname);
      if (!row) { response.writeHead(404); response.end(); return; }
      const bytes = row.text === undefined ? await readFile(row.path) : Buffer.from(row.text);
      if (row.sha256 && sha256(bytes) !== row.sha256) throw new Error('Changed preview resource: ' + row.path);
      response.writeHead(200, { 'Content-Type': row.mime, 'Cache-Control': 'no-store' });
      response.end(bytes);
    } catch (error) {
      console.error(error);
      response.writeHead(500); response.end('Preview resource failed');
    }
  });
  server.listen(config.port, '127.0.0.1', () => console.log(JSON.stringify({ url: 'http://127.0.0.1:' + config.port + '/', pid: process.pid, ordinaryBuild: config.buildPointer, formalWorkerReplaced: false })));
}

await main();
