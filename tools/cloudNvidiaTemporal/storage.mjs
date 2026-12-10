import {readdir,stat} from 'node:fs/promises';

/** Count all three task families without copying, deleting or scanning unrelated trees.
 * @param {{stage:string,artifacts:string,taskDirectory:string}} c New task's owned roots.
 * @returns {Promise<{newBytes:number,priorBytes:number,combinedBytes:number}>} Byte snapshot including profiles/evidence.
 * @throws {Error} Filesystem failure other than a not-yet-created named root.
 */
export async function storage(c){let newBytes=0,priorBytes=0;for(const root of [c.stage,c.artifacts,c.taskDirectory,'tools/cloudNvidiaTemporal','tests/browser/cloudNvidiaTemporal','tests/render/volume/cloudNvidiaTemporal'])newBytes+=await treeBytes(root);for(const family of ['cloudTemporal','cloudPrecision'])for(const root of ['.tmp/.build/'+family,'artifacts/migration/'+family,'tools/'+family,'tests/browser/'+family,'tests/render/volume/'+family,'tests/fixtures/'+family])priorBytes+=await treeBytes(root);for(const root of ['.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction','.ai/subagents_tasks/2026-11-15/cloud-portable-precision'])priorBytes+=await treeBytes(root);return {newBytes,priorBytes,combinedBytes:newBytes+priorBytes};}
/** Count a specifically named tree; each recursion descends one child and accumulates file sizes.
 * @param {string} folder Explicit task tree. @returns {Promise<number>} File bytes, zero when not created.
 * @throws {Error} Non-ENOENT read/stat failure.
 */
export async function treeBytes(folder){let entries;try{entries=await readdir(folder,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return 0;throw error;}let total=0;for(const entry of entries){const file=folder+'/'+entry.name;total+=entry.isDirectory()?await treeBytes(file):(await stat(file)).size;}return total;}
