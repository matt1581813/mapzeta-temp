import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

const c = JSON.parse(await readFile('tools/cloudSpatialCurrent/config.json', 'utf8'));
const baseline = JSON.parse(await readFile(c.taskDirectory + '/baseline.json', 'utf8'));
const passed = JSON.parse(await readFile(baseline.passedAlphaExecution.path, 'utf8'));
for (const row of baseline.products.filter(row => row.path !== baseline.path)) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Protected Alpha/repair input changed: ' + row.path);
const origin = passed.sources.find(row => row.path === 'tools/cloudAlphaHistory/offline.mjs');
const bytes = await readFile(origin.archive);
if (sha256(bytes) !== origin.sha256) throw new Error('Passed offline driver changed');
let code = bytes.toString('utf8');
for (const [before, after] of [["'tools/cloudAlphaHistory/config.json'", "'tools/cloudSpatialCurrent/config.json'"], ["'./archives.mjs'", JSON.stringify(pathToFileURL(path.resolve('tools/cloudAlphaHistory/archives.mjs')).href)]]) {
  if (code.split(before).length !== 2) throw new Error('Offline task adapter hunk mismatch');
  code = code.replace(before, after);
}
await mkdir(c.stage, { recursive: true });
const file = c.stage + '/offlineDriver.mjs';
await writeFile(file, code);
await import(pathToFileURL(path.resolve(file)).href);
