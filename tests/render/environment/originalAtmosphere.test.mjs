import assert from "node:assert/strict";
import {it} from "node:test";
import jasmineCore from "jasmine-core";

/** Run retained original numerical/style/scheduler bodies with the actual MapZeta owners.
 * @param {import("node:test").TestContext} context Node diagnostics for exact migrated/pending case counts.
 * @returns {Promise<void>} No skipped or failed numerical assertions.
 * @throws {Error} Any failed original assertion or unexpected case count.
 */
async function _originalSpecs(context){jasmineCore.installGlobals();const env=jasmineCore.jasmine.getEnv(),results=[];env.configure({random:false});env.addReporter({specDone:result=>results.push({name:result.fullName,status:result.status,failures:result.failedExpectations.map(item=>item.message)})});await import("../../legacy/atmosphere/atmosphereParametersOriginalSpecs.mjs");await import("../../legacy/atmosphere/atmosphereStylesOriginalSpecs.mjs");await import("../../legacy/atmosphere/atmosphereCoordinatesOriginalSpecs.mjs");await import("../../legacy/atmosphere/atmosphereSchedulerOriginalSpecs.mjs");const final=await env.execute();context.diagnostic(JSON.stringify({cases:results.length,passed:results.filter(item=>item.status==="passed").length}));assert.equal(results.length,46);assert.equal(final.overallStatus,"passed",JSON.stringify(results.filter(item=>item.status!=="passed"),null,2));}
it("original atmosphere parameters/styles/coordinates and medium settlement",_originalSpecs);
