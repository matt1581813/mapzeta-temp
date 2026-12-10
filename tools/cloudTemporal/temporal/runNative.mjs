import {readFile} from 'node:fs/promises';
/** Reject native execution under this phase's closed budget before importing a browser API.
 * @param {string} configPath Offline stage config; no launch budget is created here.
 * @returns {Promise<never>} Always rejects until the main reviewer supplies a separate future runner/budget.
 * @throws {Error} Explicit closed-budget message; no server/browser/GPU is started.
 */
export async function main(configPath){const config=JSON.parse(await readFile(configPath,'utf8'));throw new Error('Native prohibited: '+config.nativeReason+' Future reviewer must provide an authorized launcher, preflight and execution closure; this offline phase has no launch budget.');}
if(process.argv[1]?.endsWith('runNative.mjs'))await main(process.argv[2]??'tools/cloudTemporal/temporal/config.json');
