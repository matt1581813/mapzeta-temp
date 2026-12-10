import {compare as compareOriginal} from '../cloudPass/compare.mjs';
import {frozenCases} from '../../tests/fixtures/cloudTemporal/scenarios.mjs';

/** Apply all accepted C2 assertions unchanged,then compare independent original/default/layer/front GPU bytes.
 * @param {{cases:object[],stable:object,encodeFailure:object,errors:string[]}} raw Actual detached native fixture report.
 * @param {{pixelAbsolute:number,pixelRelative:number,shadowWorldMeters:number}} limits Frozen existing color/space bounds.
 * @returns {{passed:boolean,original:object,failures:object[],statistics:object,nonzeroCloudPixels:number,perspectiveFarZero:number}} Complete retained gate result.
 * @throws {Error} A malformed result boundary cannot be treated as passing.
 */
export function compare(raw,limits){
 const original=compareOriginal({...raw,cases:raw.cases.filter(value=>frozenCases.includes(value.name))},limits),failures=[],statistics={defaultVsFrozen:{count:0,maximum:0,unequal:0},composedVsFrozen:{count:0,maximum:0,unequal:0},layerPhysical:{count:0,maximum:0,unequal:0},frontVsFrozen:{count:0,maximum:0,unequal:0}};let nonzeroCloudPixels=0,perspectiveFarZero=0;
 /** Keep every distinct numerical failure count while bounding detailed evidence size. */
 function require(ok,name,where){if(!ok&&failures.length<100)failures.push({name,where});}
 /** Compare actual GPU values;expected values come from the independently frozen GPU entry. */
 function value(name,actual,expected,bound,where){const stats=statistics[name],error=Math.abs(actual-expected);stats.count++;if(actual!==expected)stats.unequal++;stats.maximum=Math.max(stats.maximum,error);require(Number.isFinite(actual)&&Number.isFinite(expected)&&error<=bound,name,{actual,expected,error,bound,...where});}
 for(const c of raw.cases){const pixels=c.width*c.height;require(c.reference.length===pixels*4&&c.layer.length===pixels*4&&c.composed.length===pixels*4&&c.front.length===pixels,'real output dimensions',c.name);for(let pixel=0;pixel<pixels;pixel++){
  const o=pixel*4,q=pixel*36,opacity=c.rays[q+15],expectedFront=c.rays[q+35];if(opacity>0)nonzeroCloudPixels++;
  for(let lane=0;lane<4;lane++){const expected=c.reference[o+lane],bound=limits.pixelAbsolute+limits.pixelRelative*Math.abs(expected);value('defaultVsFrozen',c.output[o+lane],expected,bound,{case:c.name,pixel,lane});value('composedVsFrozen',c.composed[o+lane],expected,bound,{case:c.name,pixel,lane});}
  for(let lane=0;lane<3;lane++){const expected=opacity===0?0:(c.rays[q+12+lane]*c.rays[q+16+lane]+c.rays[q+20+lane]*opacity)*c.rays[q+19];value('layerPhysical',c.layer[o+lane],expected,limits.pixelAbsolute+limits.pixelRelative*Math.abs(expected),{case:c.name,pixel,lane});}
  require(c.layer[o+3]===opacity,'original opacity remap',{case:c.name,pixel,actual:c.layer[o+3],expected:opacity});value('frontVsFrozen',c.front[pixel],expectedFront,opacity===0?0:limits.shadowWorldMeters,{case:c.name,pixel});if(opacity===0)require(c.layer.slice(o,o+4).every(component=>component===0)&&c.front[pixel]===-1,'invalid layer zero/front sentinel',{case:c.name,pixel});
  if(c.name==='perspective-covered-far-zero'&&c.coverage[o+3]>0&&c.depth[pixel]===0)perspectiveFarZero++;
 }}
 require(nonzeroCloudPixels>0,'nonempty independent cloud control',nonzeroCloudPixels);require(perspectiveFarZero>0,'real covered perspective depth-zero boundary',perspectiveFarZero);require(raw.cases.some(c=>c.name==='cloud-background-alpha-075')&&raw.cases.some(c=>c.name==='cloud-background-alpha-zero'),'background alpha controls');
 const failure=raw.encodeFailure;require(failure.failed&&failure.colorLoanCleared&&failure.frontLoanCleared&&JSON.stringify(failure.before)===JSON.stringify(failure.after),'native layer encode failure/loan cleanup',failure);for(const key of ['layer','reference','composition'])require(raw.stable.after[key]-raw.stable.before[key]===32,'32 genuine stable '+key,raw.stable);require(raw.nativeFinal.texturesCreatedAfterBackendReady===0&&raw.nativeFinal.buffersCreatedAfterBackendReady===0,'all instrumented real native textures/buffers retired',raw.nativeFinal);
 return {passed:original.passed&&failures.length===0,original,failures,statistics,nonzeroCloudPixels,perspectiveFarZero,notes:['Color bounds unchanged:abs1e-5+rel1e-4.','Default unequal float counts retained even when inside the unchanged bound.','Front compared with the frozen GPU ray/march representative front,not only with a sign test;0.02 mapped-metre C2 spatial bound.','Perspective covered raw0 is an explicit native attachment-boundary fixture:clear0 with actual raster coverage and depth writes disabled;it is not a finite opaque point.','No native execution is implied by CPU/strict/build success.']};
}
