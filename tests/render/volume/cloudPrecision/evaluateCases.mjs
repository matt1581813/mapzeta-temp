import {Float32Model} from './Float32Model.mjs';

/** Quantify independent expected values against f32 models, explicitly not a GPU result.
 * @param {object[]} cases Deterministic source inputs/oracles. @returns {object[]} Bounded per-factor diagnostics.
 */
export function evaluateCases(cases){
 const reports=[];for(const variant of ['separate','multiply','root','remainder','surface','fused']){
  const model=new Float32Model(variant),surfaceModel=variant==='surface'||variant==='fused'?model:new Float32Model('separate'),report={variant,products:_stats('word difference'),positions:_stats('mapped metres'),sphereNear:_stats('mapped metres'),sphereFar:_stats('mapped metres'),height:_stats('mapped metres'),remainder:_stats('mapped metres, no new quality gate'),surface:_stats('word difference'),rootLow:_stats('mapped metres'),validityMismatch:0,nonzeroResidualControls:0,exactResidualWords:0,strongRemainders:[]};
  for(const item of cases){
   const p={high:item.high,low:item.low};
   if(item.kind===1||item.kind===5){const actual=(item.kind===5?surfaceModel:model).multiply(item.a,item.b),stats=item.kind===5?report.surface:report.products;_record(stats,Math.max(Math.abs(actual[0]-item.expected[0]),Math.abs(actual[1]-item.expected[1])),item);if(item.kind===1&&item.expected[1]!==0){report.nonzeroResidualControls++;if(actual[0]===item.expected[0]&&actual[1]===item.expected[1])report.exactResidualWords++;}}
   else if(item.kind===2){const actual=model.position(item.high,item.low,item.bh,item.bl);for(let i=0;i<3;i++){if(item.offset){const pair=model.add([actual.high[i],actual.low[i]],[Math.fround(item.offset[i]*Math.fround(item.bh[i]+item.bl[i])),0]);actual.high[i]=pair[0];actual.low[i]=pair[1];}_record(report.positions,actual.high[i]+actual.low[i]-item.expected[i],item);}}
   else if(item.kind===3){const actual=model.sphere(p,item.direction,item.radius,item.height);if(actual.valid!==item.expected.valid)report.validityMismatch++;if(actual.valid&&item.expected.valid){_record(report.sphereNear,actual.near[0]+actual.near[1]-item.expected.near,item);_record(report.sphereFar,actual.far[0]+actual.far[1]-item.expected.far,item);}_record(report.height,model.height(p,item.radius)-item.expected.height,item);}
   else if(item.kind===4){const actual=model.remainder(p,item.normal,item.period);_record(report.remainder,actual-item.expected,item);if(item.strong)report.strongRemainders.push({id:item.id,period:item.period,actual,expected:item.expected,units:'mapped metres'});}
   else if(item.kind===7){const actual=model.rootResidual(item.a);_record(report.rootLow,actual[1]-Math.fround(item.expectedLow),item);}
  }
  report.multiplyRange={minimumOperand:model.minimumOperand,maximumOperand:model.maximumOperand,minimumExponentSum:model.minimumExponentSum,maximumExponentSum:model.maximumExponentSum,outsideSplitDomain:model.outsideSplitDomain,operations:model.multiplyCount};reports.push(report);
 }return reports;
}
/** @private Error group; 0.02 applies only to geometry groups in the caller's interpretation. */
function _stats(unit){return {unit,count:0,maximum:0,over002:0,worst:null};}
/** @private Bounded signed evidence, preserving input identity and oracle values. */
function _record(stats,error,item){stats.count++;if(Math.abs(error)>.02)stats.over002++;if(Math.abs(error)>stats.maximum){stats.maximum=Math.abs(error);stats.worst={id:item.id,label:item.label,error};}}
