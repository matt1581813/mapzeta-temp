import assert from 'node:assert/strict';

/** Require one actual native Scene frame to carry the expected finite compute sequence and acceptance outcome.
 * @param {object} actual Native adapter identity,encoder/finish/render counts,compute rows,submit identities and ordered events.
 * @param {object} expected Fixed fixture contract:workgroups is a list of XYZ dispatch tuples,pipelines is the native selection count,rejected is the explicit queue-fault flag.
 * @returns {void} No value;all identity,order and submission assertions must hold.
 * @throws {Error} Any unexpected encoder/pass/dispatch/finish/submit identity or order;no measured event is filtered.
 */
export function assertComputeSubmission(actual,expected){
  const info=actual.adapter,identity=`${info.vendor} ${info.architecture} ${info.device} ${info.description}`;assert.ok(identity.trim().length>0);assert.equal(/swiftshader|software|warp/i.test(identity),false);
  assert.equal(actual.encoders,1);assert.equal(actual.finishes,1);assert.equal(actual.renderPasses,1);assert.equal(actual.compute.length,expected.workgroups.length===0?0:1);
  if(expected.workgroups.length>0){const pass=actual.compute[0];assert.equal(pass.encoder,1);assert.equal(pass.ended,true);assert.equal(pass.pipelines,expected.pipelines);assert.deepEqual(pass.workgroups,expected.workgroups);}
  assert.deepEqual(actual.submits,[{encoders:[1],accepted:!expected.rejected}]);
  const compute=[];if(expected.workgroups.length>0){compute.push('computeBegin');if(expected.pipelines===1)compute.push('pipeline');for(const _dispatch of expected.workgroups){if(expected.pipelines!==1)compute.push('pipeline');compute.push('dispatch');}compute.push('computeEnd');}
  assert.deepEqual(actual.events.map(event=>event.kind),['encoder','renderBegin','renderEnd',...compute,'finish','submitAttempt',...(expected.rejected?[]:['submitAccepted'])]);for(const event of actual.events)assert.equal(event.encoder,1);
}
