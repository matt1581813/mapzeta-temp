import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';
/** Build only affected real CPU implementations and run one bounded Node test process;root/core build is not invoked.
 * @param {string} configPath Explicit dependency/stage configuration.
 * @param {string} [reportPath] Separate caller-owned log path;defaults to the implementation evidence log.
 * @returns {Promise<void>} Retained actual test output.
 * @throws {Error} Build or actual test failure.
 */
export async function main(configPath,reportPath){const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),config=JSON.parse(await readFile(configPath,'utf8')),stage=path.resolve(root,config.stage,'cpu'),log=path.resolve(root,reportPath??'artifacts/migration/cloudWgslFoundation/cpuResults.log');await mkdir(stage,{recursive:true});await mkdir(path.dirname(log),{recursive:true});await build({absWorkingDir:root,entryPoints:['tests/render/volume/clouds/CloudParameters.test.mjs'],outdir:stage,bundle:true,platform:'node',format:'esm',packages:'external',target:'node24',alias:{'three/tsl':path.join(config.dependencies,'three/build/three.tsl.js'),'three/webgpu':path.join(config.dependencies,'three/build/three.webgpu.js'),'three':path.join(config.dependencies,'three'),'tiny-invariant':path.join(config.dependencies,'tiny-invariant/dist/tiny-invariant.esm.js')}});const result=spawnSync(process.execPath,['--max-old-space-size=2048','--test','--test-concurrency=1',path.join(stage,'CloudParameters.test.js')],{cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:4*1024*1024});await writeFile(log,result.stdout+result.stderr);console.log(result.stdout);if(result.status!==0)throw new Error('Affected CPU tests failed:'+result.status);}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(path.resolve(process.argv[2]),process.argv[3]);
