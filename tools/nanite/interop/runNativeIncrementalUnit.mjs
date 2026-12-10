import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {projectRoot,runNode} from '../../projectTools.mjs';
/** Build and execute only the resource/address regression slice, with bounded Node workers and real fixture inputs.
 * @param {string} configPath JSON listing tests and their reconstructible .tmp/.build output directory.
 * @returns {Promise<void>} Resolves after all actual production-module tests pass; no browser/core/dist build.
 * @throws {Error} On compilation, fixture IO or any failed test/timeout.
 */
export async function main(configPath){const config=JSON.parse(await readFile(configPath,'utf8')),built=await build({absWorkingDir:projectRoot,entryPoints:config.entries,outdir:config.outputDirectory,outbase:'tests',bundle:true,platform:'node',format:'esm',target:'node22',packages:'external',metafile:true});const files=Object.entries(built.metafile.outputs).filter(([,value])=>value.entryPoint!==undefined).map(([file])=>file);await runNode(['--test','--test-concurrency=2','--test-timeout=30000',...files],{NODE_OPTIONS:'--max-old-space-size=2048'});}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main(resolve(process.argv[2]??'tools/nanite/interop/nativeIncrementalUnitConfig.json'));
