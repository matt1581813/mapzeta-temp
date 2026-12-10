import assert from 'node:assert/strict';

/** Require managed accounting to remain stable in every original native 32-frame window.
 * @param {object} report Original residency driver report after all geometry/pixel gates passed.
 * @param {number} expectedBytes Three actual geometry streams derived from the admitted source directory plus original prefix.
 * @returns {{stableWindows:number,managedBytes:number,managedBackings:number,finalZero:boolean}} Additional accounting evidence, not a substitute geometry test.
 * @throws {Error} Missing evidence, drift, premature retirement, nonzero final charge or an incomplete original run.
 */
export function assertNaniteBackingReport(report,expectedBytes){
 assert.equal(report.status,'passed');assert.deepEqual(report.errors,[]);assert.equal(report.runs.length,2);
 const candidate=report.runs.find(row=>row.reference===false),oracle=report.runs.find(row=>row.reference===true);
 assert.ok(candidate&&oracle);assert.ok(Number.isSafeInteger(expectedBytes)&&expectedBytes>0);
 const windows=[candidate.started,candidate.loaded,candidate.stable,candidate.residency,candidate.residency.stable,oracle.started];
 for(let index=0;index<windows.length;index++){
  const row=windows[index],before=row.before.backing,after=row.after.backing,bytes=index===5?0:expectedBytes,count=index===5?0:3;
  assert.ok(before&&after,`Missing Manager evidence in window ${index}`);
  assert.equal(row.after.serial-row.before.serial,32);assert.deepEqual(after,before,`Manager drift in stable window ${index}`);
  assert.equal(after.backingBytes,bytes);assert.equal(after.budgetChargedBytes,bytes);assert.equal(after.backingCount,count);
  assert.equal(after.retiringBackingBytes,0);assert.equal(after.retiringBackingCount,0);assert.equal(after.pendingCreateReservedBytes,0);assert.equal(after.pendingCreateCount,0);assert.equal(after.active,true);
 }
 for(const row of report.runs){
  const final=row.remaining.backing;assert.ok(final);
  for(const field of ['backingBytes','budgetChargedBytes','backingCount','retiringBackingBytes','retiringBackingCount','pendingCreateReservedBytes','pendingCreateCount'])assert.equal(final[field],0,field);
  assert.equal(final.active,false);
 }
 return {stableWindows:6,managedBytes:expectedBytes,managedBackings:3,finalZero:true};
}
