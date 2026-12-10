import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createScenarios} from '../../tests/fixtures/cloudWgslFoundation/scenarios.mjs';
/** Freeze actual f32 batch bytes and prove the original160 queries are unchanged before another native attempt.
 * @param {string} configPath Explicit stage/threshold configuration;adds only input-version/hash fields.
 * @returns {Promise<void>} Frozen320-query binary/JSON and source identity.
 * @throws {Error} If the original prefix differs or fixed files cannot be saved.
 */
export async function main(configPath){const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),oldPath=path.join(root,'artifacts/migration/cloudWgslFoundation/native/2026-11-12T06-35-55-064Z/recoveredSources/scenarios.mjs'),original=await import(pathToFileURL(oldPath).href),old=original.createScenarios(),current=createScenarios(),oldBytes=Buffer.from(new Float32Array(old.values).buffer),bytes=Buffer.from(new Float32Array(current.values).buffer);assert.equal(old.count,160);assert.equal(current.count,320);assert.deepEqual(bytes.subarray(0,oldBytes.length),oldBytes);const binaryPath='tests/fixtures/cloudWgslFoundation/packedInputs.bin';await writeFile(path.join(root,binaryPath),bytes);const source=await readFile(path.join(root,'tests/fixtures/cloudWgslFoundation/scenarios.mjs'));const manifest={version:'original160PlusAppended160PlanetDirections',count:320,originalCount:160,appendedCount:160,queryStrideFloats:40,outputRows:13,packedInputPath:binaryPath,packedSha256:createHash('sha256').update(bytes).digest('hex'),originalPrefixSha256:createHash('sha256').update(oldBytes).digest('hex'),sourceSha256:createHash('sha256').update(source).digest('hex'),purpose:'Original zero-tau paths retained;appended angles and lower-layer heights provide deterministic multi-step extinction coverage without changing density/thresholds.'};await writeFile(path.join(root,'tests/fixtures/cloudWgslFoundation/inputManifest.json'),JSON.stringify(manifest,null,2)+'\n');const config=JSON.parse(await readFile(configPath,'utf8'));config.inputVersion=manifest.version;config.packedInputSha256=manifest.packedSha256;await writeFile(configPath,JSON.stringify(config,null,2)+'\n');console.log(JSON.stringify(manifest));}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(path.resolve(process.argv[2]));
