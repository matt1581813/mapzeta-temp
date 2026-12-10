import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {readNativePageRange,inspectNativeLodDirectory} from './inspectNativeLodDirectory.mjs';

test('native range key distinguishes empty/root/streamed continuous ranges',()=>{assert.deepEqual(readNativePageRange(0,[],9),[]);assert.deepEqual(readNativePageRange(1,[],9),[0]);assert.deepEqual(readNativePageRange(0x40000021,[],9),[1]);assert.deepEqual(readNativePageRange(0x40000002,[],9),[0,1]);});
test('native multi-range lookup preserves noncontiguous pages',()=>{assert.deepEqual(readNativePageRange(0xc0000002,[1,0x40000081],9),[0,4]);});
test('malformed range dictionaries and resource bounds fail at metadata ingress',()=>{for(const lookup of [[],[0],[0x80000001],[-1],[0x40000121]])assert.throws(()=>readNativePageRange(0x80000001,lookup,9));assert.throws(()=>readNativePageRange(0x40000121,[],9));assert.throws(()=>readNativePageRange(-1,[],9));});
test('real native parent fixups prove complete group replacement across pages',async()=>{
  const config=JSON.parse(await readFile(new URL('./nativeLodDirectoryConfig.json',import.meta.url),'utf8')),report=await inspectNativeLodDirectory(config),m=report.resources[0];
  assert.equal(m.id,'mesh90');assert.deepEqual(m.rootCut.map(c=>c.cluster),[6,7,8,9,10,11,12,13]);assert.equal(m.rootCut.reduce((n,c)=>n+c.triangles,0),504);
  const [fine,middle,cross]=m.groups.filter(g=>g.fixupPage===1);
  assert.deepEqual(fine.parents[0].clusters,Array.from({length:27},(_,i)=>i+5));assert.deepEqual(fine.parents[0].parentGroups,[{fixupPage:1,index:1}]);
  assert.deepEqual(middle.parents.map(p=>[p.page,p.clusters]),[[0,[14,15,16,17,18,19,20,21,22]],[1,[0,1,2,3,4]]]);assert.deepEqual(middle.parents.map(p=>p.parentGroups),[[{fixupPage:1,index:2}],[{fixupPage:1,index:2}]]);
  assert.deepEqual(cross.parts.map(p=>[p.page,p.firstCluster,p.numClusters]),[[0,14,9],[1,0,5]]);assert.deepEqual(cross.parents[0].clusters,[6,7,8,9,10,11,12,13]);assert.deepEqual(cross.parents[0].parentGroups,[{fixupPage:0,index:0}]);
  assert.equal(m.hierarchy[2].maxParentLodError,'Infinity');assert.equal(m.hierarchy[0].initialFallback,true);assert.equal(m.memory.expandedPositionNormalBytes+m.memory.fullIndexBytes,421128);assert.equal(m.memory.diskPagePayloadBytes,115984);assert.equal(m.memory.nativeFixedSlotCapacityBytes,163840);assert.equal(m.memory.nativePackedGpuUsedBytes,null);assert.equal(report.resources[1].rootCut.reduce((n,c)=>n+c.triangles,0),132);
});
