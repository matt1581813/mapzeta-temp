import { build } from 'esbuild';
import { createServer } from 'node:http';
import { createReadStream, writeFileSync } from 'node:fs';
import { readFile, writeFile, mkdir, access, open } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const runFile = promisify(execFile);
const referenceHead = '55e36d6f5649c3d110300ec28d5824f8e72a2a78';

/** Validate actual submitted-frame timestamps, rather than trusting DOM visibility. */
export function validateCadence(frames, durationMs, motion = true) {
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 20000 ||
      frames.some((t, i) => !Number.isFinite(t) || t < 0 || (i > 0 && t <= frames[i - 1]))) {
    throw new Error('Frame timestamps must be a bounded strictly increasing numeric array');
  }
  const intervals = frames.slice(1).map((time, i) => time - frames[i]);
  const sorted = [...intervals].sort((a, b) => a - b);
  const phases = [0, 0, 0, 0];
  if (motion) for (const time of frames) phases[Math.min(3, Math.floor(time / 4000))]++;
  const fps = 1000 * (frames.length - 1) / (frames.at(-1) - frames[0]);
  const p95Ms = sorted[Math.floor((sorted.length - 1) * .95)];
  const maxMs = sorted.at(-1);
  const reasons = [];
  if (frames[0] > 250 || frames.at(-1) < durationMs || frames.at(-1) > durationMs + 250) reasons.push('incomplete observation window');
  if (fps < 20 || frames.length < Math.ceil(durationMs / 1000 * 20)) reasons.push('fewer than 20 actual frames per second');
  if (p95Ms > 100 || maxMs > 250) reasons.push('noncontinuous frame cadence');
  if (motion && phases.some(count => count < 60)) reasons.push('a four-second motion phase has fewer than 60 actual frames');
  return { passed: reasons.length === 0, reasons, frameCount: frames.length, fps, p95Ms, maxMs,
    phaseFrameCounts: motion ? phases : undefined, intervals };
}

/** Inspect the actual saved WebM packet times; MediaRecorder headers can omit duration. */
async function inspectVideo(file, executable) {
  const { stdout } = await runFile(executable, ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height:packet=pts_time', '-show_streams', '-show_packets', '-of', 'json', file],
  { timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true });
  const decoded = JSON.parse(stdout);
  const times = decoded.packets.map(packet => Number(packet.pts_time) * 1000);
  const intervals = times.slice(1).map((time, i) => time - times[i]);
  return { width: decoded.streams[0].width, height: decoded.streams[0].height, encodedFrames: times.length,
    firstPacketMs: times[0], lastPacketMs: times.at(-1), packetSpanMs: times.at(-1) - times[0],
    encodedFps: 1000 * (times.length - 1) / (times.at(-1) - times[0]),
    maxPacketGapMs: intervals.length ? Math.max(...intervals) : null, packetIntervals: intervals };
}

async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('Reference JSON exceeds 1 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

/** Own a single server session and a persistent four-recording repair-group ledger. */
export async function createEvidenceServer(config, buildIdentity, routes) {
  const serverId = randomUUID();
  const directory = path.resolve(config.evidence, serverId);
  await mkdir(directory, { recursive: true });
  const sourceSHA = createHash('sha256').update(JSON.stringify(buildIdentity)).digest('hex');
  const hostSHA = createHash('sha256').update(await readFile('tools/cloudReferenceVisual/main.mjs')).digest('hex');
  const session = { serverId, sourceSHA, hostSHA, reference: referenceHead, pid: process.pid,
    startedUTC: new Date().toISOString(), directory, policy: { durationMs: 16000, minimumFps: 20,
      maxFrameGapMs: 250, minimumFramesPerPhase: 60, maxRecordings: 4 }, records: [] };
  await writeFile(path.join(directory, 'buildIdentity.json'), JSON.stringify(buildIdentity, null, 2), { flag: 'wx' });
  let ledger;
  try { ledger = JSON.parse(await readFile(config.ledger, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; ledger = { group: 'repair1', recordings: [] }; }
  const active = new Map();
  let currentId;
  const lifecyclePath = path.join(directory, 'serverLifecycle.json');
  const lifecycle = { serverId, pid: process.pid, startedUTC: session.startedUTC, state: 'starting', sourceSHA };
  function lifecycleWrite() { writeFileSync(lifecyclePath, JSON.stringify(lifecycle, null, 2)); }
  lifecycleWrite();
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/session') { sendJson(response, 200, session); return; }
      if (request.method === 'POST' && url.pathname === '/video') {
        const record = active.get(url.searchParams.get('id'));
        if (!record || record.video || record.uploading || url.searchParams.get('server') !== serverId) {
          sendJson(response, 409, { error: 'Unknown, stale or duplicate recording upload' }); return;
        }
        record.uploading = true;
        const file = path.join(record.directory, 'video.webm');
        const handle = await open(file, 'wx');
        const hash = createHash('sha256');
        let bytes = 0;
        try {
          for await (const chunk of request) {
            bytes += chunk.length;
            if (bytes > 48 * 1024 * 1024) throw new Error('Recording exceeds 48 MiB; partial file retained');
            hash.update(chunk);
            await handle.writeFile(chunk);
          }
          if (bytes === 0) throw new Error('Empty recording');
          await handle.sync();
        } finally { await handle.close(); }
        record.video = { file, bytes, sha256: hash.digest('hex'), committedUTC: new Date().toISOString() };
        record.status = 'video_committed';
        sendJson(response, 200, { recordingId: record.id, ...record.video }); return;
      }
      if (request.method === 'POST') {
        const data = await readJson(request);
        if (data.serverId !== serverId || data.hostSHA !== hostSHA) {
          sendJson(response, 409, { error: 'Page/server source session changed; reload instead of reusing an old saved label' }); return;
        }
        if (url.pathname === '/preflight') {
          const cadence = validateCadence(data.frames, 2000, false);
          const native = data.canvas?.[0] === 2560 && data.canvas?.[1] === 1440 && data.adapter?.vendor === 'nvidia';
          const result = { ...data, cadence, passed: cadence.passed && native, native,
            savedUTC: new Date().toISOString(), sourceSHA };
          const file = path.join(directory, 'preflight-' + randomUUID() + '.json');
          await writeFile(file, JSON.stringify(result, null, 2), { flag: 'wx' });
          sendJson(response, 200, { passed: result.passed, cadence, native, file }); return;
        }
        if (url.pathname === '/recording') {
          if (currentId || ledger.recordings.length >= 4) { sendJson(response, 409, { error: 'Recording active or four-recording group exhausted' }); return; }
          if (!['below', 'inside', 'above'].includes(data.case) || !['upscale', 'full'].includes(data.mode)) throw new Error('Invalid recording case/mode');
          const id = randomUUID();
          const record = { id, serverId, sourceSHA, case: data.case, mode: data.mode,
            createdUTC: new Date().toISOString(), status: 'allocated', directory: path.join(directory, id) };
          await mkdir(record.directory);
          await writeFile(path.join(record.directory, 'allocated.json'), JSON.stringify({ ...record, native: data }, null, 2), { flag: 'wx' });
          ledger.recordings.push({ id, serverId, case: data.case, mode: data.mode, createdUTC: record.createdUTC });
          await writeFile(config.ledger, JSON.stringify(ledger, null, 2));
          active.set(id, record); currentId = id; session.records.push(record);
          sendJson(response, 200, record); return;
        }
        if (url.pathname === '/complete') {
          const record = active.get(data.recordingId);
          if (!record?.video || record.completedUTC || data.case !== record.case || data.mode !== record.mode) {
            sendJson(response, 409, { error: 'No matching committed video or recording already completed' }); return;
          }
          const cadence = validateCadence(data.frames, 16000);
          let encoded;
          let probeError;
          try { encoded = await inspectVideo(record.video.file, config.ffprobe); }
          catch (error) { probeError = error.message; }
          const encodedValid = encoded?.width === 2560 && encoded.height === 1440 && encoded.encodedFrames >= 320 &&
            encoded.packetSpanMs >= 15500 && encoded.packetSpanMs <= 18000 && encoded.maxPacketGapMs <= 250;
          const nativeValid = data.canvas?.[0] === 2560 && data.canvas?.[1] === 1440 && data.adapter?.vendor === 'nvidia';
          const valid = cadence.passed && encodedValid && nativeValid && !data.abortReason;
          record.status = valid ? 'saved_valid_cadence' : 'saved_invalid_observation';
          record.completedUTC = new Date().toISOString(); currentId = undefined;
          const result = { ...data, sourceSHA, cadence, encoded, probeError, nativeValid,
            valid: Boolean(valid), video: record.video, completedUTC: record.completedUTC,
            status: record.status, note: 'Cadence/identity validation only. The 20 FPS floor rejects severe throttling; high-frequency flicker conclusions require actual encoded FPS. Render-call FPS and encoded FPS are separate; lossy recording overhead and visual quality remain separate.' };
          await writeFile(path.join(record.directory, 'result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
          sendJson(response, 200, { ...record, valid: Boolean(valid), cadence, encoded, probeError }); return;
        }
        if (url.pathname === '/result') {
          const file = path.join(directory, 'event-' + randomUUID() + '.json');
          await writeFile(file, JSON.stringify({ ...data, sourceSHA, savedUTC: new Date().toISOString() }, null, 2), { flag: 'wx' });
          sendJson(response, 200, { file, committed: true }); return;
        }
      }
      const route = routes.get(url.pathname);
      if (!route) { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { 'Content-Type': route[1], 'Cache-Control': 'no-store' });
      createReadStream(route[0]).pipe(response);
    } catch (error) {
      console.error(error);
      if (!response.headersSent) sendJson(response, 500, { error: error.message }); else response.end();
    }
  });
  server.on('listening', () => { lifecycle.state = 'listening'; lifecycle.port = server.address().port; lifecycleWrite(); });
  server.on('close', () => { lifecycle.state = 'closed'; lifecycle.endedUTC = new Date().toISOString(); lifecycleWrite(); });
  return { server, session, directory, lifecycle };
}

/** Bundle unchanged upstream implementations and serve only explicit local routes. */
async function main() {
  const config = JSON.parse(await readFile('tools/cloudReferenceVisual/config.json', 'utf8'));
  await mkdir(config.output, { recursive: true });
  await mkdir(config.evidence, { recursive: true });
  const reference = path.resolve(config.reference);
  const ts = JSON.parse(await readFile(path.join(reference, 'tsconfig.base.json'), 'utf8'));
  const alias = Object.fromEntries(Object.entries(ts.compilerOptions.paths).map(([key, values]) => [key, path.resolve(reference, values[0])]));
  alias.three = path.join(config.dependencies, 'three');
  alias['three/webgpu'] = path.join(config.dependencies, 'three/build/three.webgpu.js');
  alias['three/tsl'] = path.join(config.dependencies, 'three/build/three.tsl.js');
  alias['three/addons'] = path.join(config.dependencies, 'three/examples/jsm');
  const supplement = path.resolve(config.supplement);
  const fetched = [];
  let fetchedBytes = 0;
  // The migration archive intentionally omitted unrelated upstream modules.
  // Restore only missing dependencies at the exact frozen commit, without
  // substituting MapZeta implementations or the differently-versioned D: tree.
  const restoreMissing = { name: 'exact-reference-supplement', setup(plugin) {
    plugin.onResolve({ filter: /^\./ }, async args => {
      const parent = args.resolveDir.startsWith(reference) ? path.relative(reference, args.resolveDir)
        : args.resolveDir.startsWith(supplement) ? path.relative(supplement, args.resolveDir) : undefined;
      if (parent === undefined) return;
      const name = path.normalize(path.join(parent, args.path));
      if (name.startsWith('..')) return;
      const extensions = path.extname(name) ? [''] : ['.ts', '.tsx', '/index.ts'];
      for (const base of [reference, supplement]) for (const extension of extensions) {
        const file = path.join(base, name + extension);
        try { await access(file); return { path: file }; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const relative = (name + extensions[0]).replaceAll('\\', '/');
      const url = 'https://raw.githubusercontent.com/ly05010419/three-geospatial/55e36d6f5649c3d110300ec28d5824f8e72a2a78/' + relative;
      const response = await fetch(url);
      if (!response.ok) throw new Error('Exact upstream dependency unavailable: ' + response.status + ' ' + relative);
      const bytes = Buffer.from(await response.arrayBuffer());
      fetchedBytes += bytes.length;
      if (bytes.length > 300000 || fetchedBytes > 2 * 1024 * 1024) throw new Error('Reference source supplement exceeds bounded allowance');
      const file = path.join(supplement, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      fetched.push({ path: relative, url, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
      return { path: file };
    });
  } };
  const hostSHA = createHash('sha256').update(await readFile('tools/cloudReferenceVisual/main.mjs')).digest('hex');
  const result = await build({ entryPoints: ['tools/cloudReferenceVisual/main.mjs'], outfile: config.output + '/main.js', bundle: true, format: 'esm', platform: 'browser', target: 'es2022', alias, nodePaths: [config.dependencies], loader: { '.glsl': 'text', '.frag': 'text', '.vert': 'text' }, plugins: [restoreMissing], metafile: true, legalComments: 'eof', logLimit: 5, define: { __CLOUD_HOST_SOURCE_SHA__: JSON.stringify(hostSHA) } });
  const identity = [];
  for (const file of [...Object.keys(result.metafile.inputs), ...Object.keys(result.metafile.outputs)]) {
    const bytes = await readFile(file);
    identity.push({ path: file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  await writeFile(config.evidence + '/buildIdentity.json', JSON.stringify({ config, identity, fetched }, null, 2));
  const pointer = JSON.parse(await readFile(config.assetsPointer, 'utf8'));
  const assets = JSON.parse(await readFile(pointer.path, 'utf8')).assets;
  const routes = new Map([['/', ['tools/cloudReferenceVisual/index.html', 'text/html; charset=utf-8']], ['/main.js', [config.output + '/main.js', 'text/javascript']]]);
  for (const asset of assets) routes.set('/assets/' + path.basename(asset.route), [asset.path, asset.route.endsWith('.png') ? 'image/png' : 'application/octet-stream']);
  // The original SkyNode initializes its star loader even when daylight
  // rendering disables stars. Keep that genuine asset dependency satisfied.
  routes.set('/assets/stars.bin', ['D:/three-geospatial/three-geospatial/packages/atmosphere/assets/stars.bin', 'application/octet-stream']);
  if (process.argv.includes('--prepare-only')) { console.log(JSON.stringify({ prepared: true, nativeRun: false, inputs: identity.length, hostSHA })); return; }
  const host = await createEvidenceServer(config, { config, identity, fetched }, routes);
  host.server.listen(config.port, '127.0.0.1', () => console.log(JSON.stringify({ url: 'http://127.0.0.1:' + config.port, ...host.session })));
  process.on('SIGINT', () => host.server.close());
  process.on('SIGTERM', () => host.server.close());
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
