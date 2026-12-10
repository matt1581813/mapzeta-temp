import assert from "node:assert/strict";
import {it} from "node:test";
import jasmineCore from "jasmine-core";

/** Run all unchanged original photometric/configuration assertions with the actual new implementation.
 * @param {import("node:test").TestContext} context Reports exact original-case totals inside the wrapper.
 * @returns {Promise<void>} No failed or skipped original assertion.
 * @throws {Error} Missing implementation, a changed case count or an original assertion failure.
 */
async function _originalSpecs(context){jasmineCore.installGlobals();const env=jasmineCore.jasmine.getEnv(),results=[];env.configure({random:false});env.addReporter({specDone:result=>results.push({name:result.fullName,status:result.status,failures:result.failedExpectations.map(item=>item.message)})});await import("../../legacy/naturalLighting/naturalLightingStateOriginalSpecs.mjs");await import("../../legacy/naturalLighting/naturalLightingConfigurationOriginalSpecs.mjs");const final=await env.execute();context.diagnostic(JSON.stringify({naturalLightingCases:results.length,passed:results.filter(item=>item.status==="passed").length}));assert.equal(results.length,14);assert.equal(final.overallStatus,"passed",JSON.stringify(results.filter(item=>item.status!=="passed"),null,2));}
it("original natural illumination and exposure configuration",_originalSpecs);
