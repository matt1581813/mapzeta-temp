import test from 'node:test';
import assert from 'node:assert/strict';
import {assertNaniteBackingReport} from './assertNaniteBackingReport.mjs';

/** Reporting-only fixture for rejecting corrupt diagnostics; never used as GPU evidence. */
function _report(){
 const ledger=bytes=>({backingBytes:bytes,budgetChargedBytes:bytes,backingCount:bytes?3:0,retiringBackingBytes:0,retiringBackingCount:0,pendingCreateReservedBytes:0,pendingCreateCount:0,active:true});
 const window=bytes=>({before:{serial:10,backing:ledger(bytes)},after:{serial:42,backing:ledger(bytes)}});
 const final=()=>({backing:{...ledger(0),active:false}});
 return {status:'passed',errors:[],runs:[{reference:false,started:window(112),loaded:window(112),stable:window(112),residency:{...window(112),stable:window(112)},remaining:final()},
  {reference:true,started:window(0),remaining:final()}]};
}
test('all six existing native windows and both owner shutdowns must be present',()=>{
 assert.deepEqual(assertNaniteBackingReport(_report(),112),{stableWindows:6,managedBytes:112,managedBackings:3,finalZero:true});
 const report=_report();report.runs.pop();assert.throws(()=>assertNaniteBackingReport(report,112));
});
test('stable-window budget or parent drift fails instead of appearing as successful cleanup',()=>{
 const report=_report();report.runs[0].stable.after.backing.backingBytes=120;assert.throws(()=>assertNaniteBackingReport(report,112));
 const missing=_report();delete missing.runs[0].loaded.after.backing;assert.throws(()=>assertNaniteBackingReport(missing,112));
});
test('pending retirement, unfinished original run and final charges cannot pass',()=>{
 const pending=_report();pending.runs[0].started.before.backing.retiringBackingCount=1;pending.runs[0].started.after.backing.retiringBackingCount=1;assert.throws(()=>assertNaniteBackingReport(pending,112));
 const failed=_report();failed.status='failed';assert.throws(()=>assertNaniteBackingReport(failed,112));
 const leak=_report();leak.runs[1].remaining.backing.pendingCreateCount=1;assert.throws(()=>assertNaniteBackingReport(leak,112));
});
