import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Standalone, one-dispatch numerical check. It does not create a Scene or touch
// the user's current preview, and serves only its explicit diagnostic routes.
async function main() {
  const source = await readFile('src/render/features/volume/clouds/shaders/cloudSampling.wgsl', 'utf8');
  const start = source.indexOf('fn cloudGlobeUv(');
  const original = source.slice(start, source.indexOf('\nfn cloudRemap4', start));
  const stable = original.replace('cloudGlobeUv(', 'stableCloudGlobeUv(').replace(
    /let m2=m\*m;[\s\S]*?return vec2f\(x,/,
    'let m2=m*m;let a=1.5+m2.x-m2.y;\n let x=m.x*sqrt(6.0/(a+sqrt(a*a-6.0*m2.x)));\n return vec2f(x,'
  ).replace('all(f.yy>f.xz)', 'all(f.yy>=f.xz)').replace('all(f.xx>f.yz)', 'all(f.xx>=f.yz)');
  const shader = original + '\n' + stable + `
@group(0) @binding(0) var<storage,read> points:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> results:array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=arrayLength(&points)){return;}
 results[id.x]=vec4f(cloudGlobeUv(points[id.x].xyz),stableCloudGlobeUv(points[id.x].xyz));
}`;
  const directory = '.ai/subagents_tasks/2026-11-17/cloud-visual-defects';
  await mkdir(directory, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(':', '-');
  await writeFile(directory + '/uvDiagnostic-' + stamp + '.wgsl', shader);
  const worker = `
const shader=${JSON.stringify(shader)};
${_worker.toString()}
_worker().then(result=>postMessage(result)).catch(error=>postMessage({status:'failed',error:String(error)}));`;
  const html = `<!doctype html><meta charset="utf-8"><title>Cloud UV numerical diagnostic</title><pre id="result">Running one compute dispatch…</pre><script>
const worker=new Worker('/worker.js');worker.onmessage=async event=>{document.getElementById('result').textContent=JSON.stringify(event.data,null,2);await fetch('/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(event.data)});worker.terminate();};worker.onerror=event=>document.getElementById('result').textContent=event.message;
</script>`;
  const server = createServer(async (request, response) => {
    if (request.url === '/' && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(html);
    } else if (request.url === '/worker.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' }); response.end(worker);
    } else if (request.url === '/result' && request.method === 'POST') {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 100000) { response.writeHead(413); response.end(); return; }
      }
      const result = JSON.parse(body);
      await writeFile(directory + '/uvDiagnostic-' + stamp + '.json', JSON.stringify({ sourceSHA: createHash('sha256').update(source).digest('hex'), ...result }, null, 2));
      response.end('saved'); console.log(body);
    } else { response.writeHead(404); response.end(); }
  });
  server.listen(8897, '127.0.0.1', () => console.log('http://127.0.0.1:8897/'));
}

// Float64 oracle uses the rationalized cubemap inverse, with the same face
// selection. Inputs cover axes, both signs, all faces and their boundaries.
async function _worker() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  const device = await adapter.requestDevice();
  const vectors = [];
  for (let face = 0; face < 6; face++) {
    for (let i = -1024; i <= 1024; i++) {
      const u = i * 0.00001;
      const v = 0.0013;
      const p = [u, v, u];
      p[Math.floor(face / 2)] = face % 2 ? -1 : 1;
      p[(Math.floor(face / 2) + 1) % 3] = u;
      p[(Math.floor(face / 2) + 2) % 3] = v;
      vectors.push(...p, 0);
    }
    for (let i = -32; i <= 32; i++) for (let j = -32; j <= 32; j++) {
      const p = [i / 32, j / 32, 0];
      p[Math.floor(face / 2)] = face % 2 ? -1 : 1;
      p[(Math.floor(face / 2) + 1) % 3] = i / 32;
      p[(Math.floor(face / 2) + 2) % 3] = j / 32;
      vectors.push(...p, 0);
    }
  }
  const input = new Float32Array(vectors);
  const count = input.length / 4;
  const module = device.createShaderModule({ code: shader });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter(message => message.type === 'error').map(message => message.message);
  if (errors.length) throw new Error(errors.join('\n'));
  device.pushErrorScope('validation');
  const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const a = device.createBuffer({ size: input.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const b = device.createBuffer({ size: input.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readback = device.createBuffer({ size: input.byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  device.queue.writeBuffer(a, 0, input);
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: a } }, { binding: 1, resource: { buffer: b } }] });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass(); pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(count / 64)); pass.end();
  encoder.copyBufferToBuffer(b, 0, readback, 0, input.byteLength); device.queue.submit([encoder.finish()]);
  await readback.mapAsync(GPUMapMode.READ);
  const values = new Float32Array(readback.getMappedRange());
  let oldMax = 0, newMax = 0, oldBad = 0, newBad = 0, oldNonfinite = 0, newNonfinite = 0;
  const examples = [];
  for (let i = 0; i < count; i++) {
    const p = Array.from(input.subarray(i * 4, i * 4 + 3));
    const length = Math.hypot(...p); const n = p.map(value => value / length); const f = n.map(Math.abs);
    let m;
    if (f[1] >= f[0] && f[1] >= f[2]) m = [n[1] > 0 ? -n[0] : n[0], n[2]];
    else if (f[0] >= f[1] && f[0] >= f[2]) m = [n[0] > 0 ? n[1] : -n[1], n[2]];
    else m = [n[0], n[2] > 0 ? n[1] : -n[1]];
    const a = 1.5 + m[0] ** 2 - m[1] ** 2;
    const x = m[0] * Math.sqrt(6 / (a + Math.sqrt(a * a - 6 * m[0] ** 2)));
    const expected = [x * .5 + .5, Math.sqrt(6 / (3 - x * x)) * m[1] * .5 + .5];
    const oldError = Math.max(Math.abs(values[i * 4] - expected[0]), Math.abs(values[i * 4 + 1] - expected[1]));
    const newError = Math.max(Math.abs(values[i * 4 + 2] - expected[0]), Math.abs(values[i * 4 + 3] - expected[1]));
    if (Number.isFinite(oldError)) oldMax = Math.max(oldMax, oldError); else oldNonfinite++;
    if (Number.isFinite(newError)) newMax = Math.max(newMax, newError); else newNonfinite++;
    if (!Number.isFinite(oldError) || oldError > 1e-6) oldBad++;
    if (!Number.isFinite(newError) || newError > 1e-6) newBad++;
    if (examples.length < 6 && oldError > .00005) examples.push({ position: p, old: values[i * 4], stable: values[i * 4 + 2], expected: expected[0] });
  }
  readback.unmap(); a.destroy(); b.destroy(); readback.destroy();
  const validation = await device.popErrorScope();
  const identity = { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description };
  device.destroy();
  return { status: newBad === 0 && !validation ? 'passed' : 'failed', adapter: identity, count, oldMaxUvError: oldMax, stableMaxUvError: newMax, oldOverTolerance: oldBad, stableOverTolerance: newBad, oldNonfinite, newNonfinite, tolerance: 1e-6, examples, validation: validation?.message ?? null };
}

await main();
