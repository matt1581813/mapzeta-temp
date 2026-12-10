import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

// The frozen, task-adapted accepted driver owns preflight, one-launch budget, deadline and shutdown.
const config = JSON.parse(await readFile('tools/cloudSpatialCurrent/config.json', 'utf8'));
const pointer = JSON.parse(await readFile(config.taskDirectory + '/latestPreparation.json', 'utf8'));
const bytes = await readFile(pointer.path);
if (sha256(bytes) !== pointer.sha256) throw new Error('Prepared Alpha manifest changed');
const manifest = JSON.parse(bytes);
if (sha256(await readFile(manifest.driver.path)) !== manifest.driver.sha256) throw new Error('Adapted native driver changed');
await import(pathToFileURL(path.resolve(manifest.driver.path)).href);
