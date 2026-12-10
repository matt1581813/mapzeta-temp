import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {projectRoot,runNode} from '../../projectTools.mjs';
/** Execute the resident lifecycle regression slice against real product modules,including embedded WGSL admission.
 * @param {string} configPath JSON test entry list and reconstructible output directory.
 * @returns {Promise<void>} All CPU/resource/native-boundary tests pass;does not launch a browser or write dist.
 * @throws {Error} Actual compilation,test or timeout failure. */
export async function main(configPath){const config=JSON.parse(await readFile(configPath,'utf8')),built=await build({absWorkingDir:projectRoot,entryPoints:config.entries,outdir:config.outputDirectory,outbase:'tests',bundle:true,platform:'node',format:'esm',target:'node22',packages:'external',loader:{'.wgsl':'text'},metafile:true});const files=Object.entries(built.metafile.outputs).filter(([,value])=>value.entryPoint!==undefined).map(([file])=>file);await runNode(['--test','--test-concurrency=2','--test-timeout=30000',...files],{NODE_OPTIONS:'--max-old-space-size=1000 --max-semi-space-size=8'});}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main(resolve(process.argv[2]??'tools/nanite/interop/nativeResidencyUnitConfig.json'));
