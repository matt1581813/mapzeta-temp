import '../sceneWorker.mjs';

const send=self.postMessage.bind(self);
/** Preserve the actual accepted 22-case Worker; add revision4's exact zero-difference regression gate.
 * @param {object} message Original case/screenshot/final result. @param {Transferable[]} transfer Original transfers.
 * @returns {void} Sends the original evidence with an additional exact regression summary.
 */
self.postMessage=(message,transfer)=>{
 if(message.result){
  const result=message.result;let components=0,fronts=0;
  try{if(result.cases.length!==22)throw new Error('Stage-one regression requires all 22 accepted cases');for(const item of result.cases){for(let i=0;i<item.reference.length;i++){if(item.output[i]!==item.reference[i]||item.composed[i]!==item.reference[i])throw new Error('Raw/layer exact regression: '+item.name+' component '+i);components++;}for(let i=0;i<item.front.length;i++){if(item.front[i]!==item.rays[(i*9+8)*4+3])throw new Error('Exact front regression: '+item.name+' pixel '+i);fronts++;}}result.revision4Regression={cases:22,components,fronts,maximumDifference:0};}
  catch(error){message={error:error.stack,evidence:result};}
 }send(message,transfer);
};
