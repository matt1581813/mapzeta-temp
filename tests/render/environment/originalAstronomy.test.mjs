import assert from "node:assert/strict";
import {it} from "node:test";
import {Matrix3} from "@cesium/core";
import jasmineCore from "jasmine-core";

/** Run the original fixed STK numerical expectations without an old engine runtime beneath the test.
 * @param {import("node:test").TestContext} context Reports every original case within this wrapper.
 * @returns {Promise<void>} Six original cases with unchanged numeric constants/epsilons.
 * @throws {Error} Missing implementation, wrong original-case count or any failed original assertion.
 */
async function _originalSpecs(context){jasmineCore.installGlobals();const env=jasmineCore.jasmine.getEnv(),results=[];env.configure({random:false});env.addReporter({specDone:result=>results.push({name:result.fullName,status:result.status,failures:result.failedExpectations.map(item=>item.message)})});beforeEach(()=>{jasmine.addMatchers({toEqualEpsilon:()=>({compare:(actual,expected,epsilon)=>({pass:typeof actual==="number"?Math.abs(actual-expected)<=epsilon:Matrix3.equalsEpsilon(actual,expected,epsilon)})})});});await import("../../legacy/astronomy/Simon1994PlanetaryPositionsOriginalSpecs.mjs");await import("../../legacy/astronomy/IauOrientationAxesOriginalSpecs.mjs");await import("../../legacy/astronomy/Iau2000OrientationOriginalSpecs.mjs");const final=await env.execute();context.diagnostic(JSON.stringify({astronomyCases:results.length,passed:results.filter(item=>item.status==="passed").length}));assert.equal(results.length,6);assert.equal(final.overallStatus,"passed",JSON.stringify(results.filter(item=>item.status!=="passed"),null,2));}
it("original STK astronomical positions and lunar orientation",_originalSpecs);
