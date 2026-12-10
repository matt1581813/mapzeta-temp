import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';

/** Freeze the current exact production bytes before any cloud edit, including parallel Nanite state.
 * @param {string} configPath New task JSON containing artifact and task paths.
 * @returns {Promise<void>} Creates an immutable baseline manifest and content-addressed sourceStore.
 * @throws {Error} Existing baseline, filesystem failure or archived-byte mismatch.
 */
export async function main(configPath){const config=JSON.parse(await readFile(configPath,'utf8')),directory=config.artifacts+'/baseline',rows=[];await mkdir(directory+'/sourceStore',{recursive:true});for(const folder of ['src','packages/cesiumCore','widgets/Source','dist'])await _inventory(folder,rows,directory);for(const file of [configPath,'package-lock.json',config.taskDirectory+'/task.md','tools/cloudPass/compare.mjs','tests/browser/cloudPass/sceneWorker.mjs','tests/browser/cloudPass/RayProbe.mjs','tests/browser/cloudPass/FixtureSurface.mjs','tests/fixtures/cloudPass/scenarios.mjs'])await _capture(file,rows,directory);const manifest={capturedAt:new Date().toISOString(),scope:'Current bytes before cloud temporal stage-one edits; no old Nanite SHA restoration.',sourceStore:'sourceStore',rows};await writeFile(directory+'/manifest.json',JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({manifest:directory+'/manifest.json',files:rows.length,cloudView:rows.find(row=>row.path.endsWith('/cloudView.wgsl')),nanite:rows.filter(row=>row.path.endsWith('/readNativeGeometryPages.ts')||row.path.endsWith('/NativeGeometry.ts'))}));}
/** @private Capture one exact file once, never overwriting a frozen hash.
 * @param {string} file Exact source path.
 * @param {Array<{path:string,bytes:number,sha256:string}>} rows Manifest ledger.
 * @param {string} directory Baseline archive directory.
 * @returns {Promise<void>} Appends verified identity.
 * @throws {Error} Filesystem failure or content-address mismatch.
 */
async function _capture(file,rows,directory){const bytes=await readFile(file),sha256=createHash('sha256').update(bytes).digest('hex');try{await writeFile(directory+'/sourceStore/'+sha256,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}if(createHash('sha256').update(await readFile(directory+'/sourceStore/'+sha256)).digest('hex')!==sha256)throw new Error('Baseline archive mismatch: '+file);rows.push({path:file,bytes:bytes.length,sha256});}
/** @private Inventory only the four explicitly protected project roots.
 * @param {string} folder Known root or descendant.
 * @param {Array<{path:string,bytes:number,sha256:string}>} rows Identity ledger.
 * @param {string} directory Baseline archive directory.
 * @returns {Promise<void>} Captures current exact files without mutation.
 * @throws {Error} Filesystem failure.
 */
async function _inventory(folder,rows,directory){for(const entry of await readdir(folder,{withFileTypes:true})){if(entry.name==='node_modules')continue;const file=folder+'/'+entry.name;if(entry.isDirectory())await _inventory(file,rows,directory);else await _capture(file,rows,directory);}}
try{await main(process.argv[2]??'tools/cloudTemporal/config.json');}catch(error){console.error(error);process.exitCode=1;}
