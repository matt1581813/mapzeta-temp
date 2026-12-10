/** Refuse browser/native startup in this offline-only task; no browser module is imported.
 * @returns {never} Never launches. @throws {Error} Current authorization has no GPU budget.
 */
export function main(){throw new Error('cloud-portable-precision revision1 is offline only; every prior GPU budget is exhausted. A future two-device run requires explicit new reviewer/user authorization.');}
if(process.argv[1]?.endsWith('native.mjs'))main();
