import {readFile} from 'node:fs/promises';
import {sha256} from './server.mjs';
import {storage} from './storage.mjs';

/** Verify the currently prepared execution closure without rebuilding any frozen product Worker.
 * @param {object} c Config paths. @returns {Promise<{manifest:object,manifestSHA:string,preparation:object}>} Exact reviewed records.
 * @throws {Error} Offline prerequisite or archive/current runtime drift.
 */
export async function prepared(c){const pointer=JSON.parse(await readFile(c.artifacts+'/latestPreparation.json','utf8')),bytes=await readFile(pointer.path);if(sha256(bytes)!==pointer.sha256)throw new Error('Preparation report SHA mismatch');const preparation=JSON.parse(bytes);if(preparation.status!=='passed-offline-preparation')throw new Error('Offline preparation did not pass');const manifestBytes=await readFile(preparation.manifest.path);if(sha256(manifestBytes)!==preparation.manifest.sha256)throw new Error('Execution closure SHA mismatch');const manifest=JSON.parse(manifestBytes);for(const row of [...manifest.sources,...manifest.references]){if(sha256(await readFile(row.archive))!==row.sha256)throw new Error('Archive changed: '+row.path);if(row.path!==c.authorization&&sha256(await readFile(row.path))!==row.sha256)throw new Error('Prepared source changed: '+row.path);}if(sha256(await readFile(c.candidateClosure))!==c.candidateSHA)throw new Error('Original candidate closure changed');return {manifest,manifestSHA:sha256(manifestBytes),preparation};}
/** Run is pending by default and rejects before server, GPU/host query, browser import, profile or reservation.
 * @param {string} configPath Owned task config. @param {'run'|'check'} mode Explicit operation.
 * @returns {Promise<object>} Offline closure status or future separately authorized native result.
 * @throws {Error} NATIVE_PENDING, identity/storage/budget gate, or actual native failure.
 */
export async function main(configPath,mode){const c=JSON.parse(await readFile(configPath,'utf8'));let authorization;if(mode!=='run'&&mode!=='check')throw new Error('Expected check or run');if(mode==='run'){authorization=JSON.parse(await readFile(c.authorization,'utf8'));if(authorization.state!=='approved'||authorization.maximumLaunches!==1||authorization.deadlineMs!==300000||!authorization.decision){const error=new Error('NATIVE_PENDING: no new NVIDIA launch approved; no server, host/GPU query, browser, profile or reservation started');error.code='NATIVE_PENDING';throw error;}if(!process.execArgv.includes('--max-old-space-size=2048'))throw new Error('Node old-space must be 2048MiB');}
 const frozen=await prepared(c),ledger=await storage(c);if(mode==='check')return {status:'checked-offline',manifestSHA:frozen.manifestSHA,storage:ledger,nativeStarted:false};if(authorization.executionClosureSHA!==frozen.manifestSHA)throw new Error('Authorization is not bound to this exact NVIDIA execution closure');if(c.deadlineMs!==300000||c.maximumRetainedBytes!==2147483648||c.gpuBlockPercent!==60)throw new Error('Reviewed native limits changed');if(ledger.combinedBytes+c.launchReserveBytes>c.maximumRetainedBytes)throw new Error('NATIVE_STORAGE_BLOCKED: need '+(ledger.combinedBytes+c.launchReserveBytes-c.maximumRetainedBytes)+' additional bytes for reviewed reserve; cumulative limit is 2GiB');
 const {execute}=await import('./execute.mjs');return await execute(c,frozen,authorization);
}
if(process.argv[1]?.endsWith('native.mjs')){try{console.log(JSON.stringify(await main(process.argv[2]??'tools/cloudNvidiaTemporal/config.json',process.argv[3]??'check')));}catch(error){console.error(error.stack??String(error));process.exitCode=1;}}
