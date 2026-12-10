import assert from "node:assert/strict";
import {it} from "node:test";
import jasmineCore from "jasmine-core";

/** Execute original capture/culling cases against the actual new numeric owners; missing implementation must fail.
 * @param {import("node:test").TestContext} context Records every original assertion result.
 * @returns {Promise<void>} Four solar, four lunar and six original culling cases pass unchanged numeric limits.
 * @throws {Error} Missing implementation, wrong count or a failed original assertion.
 */
async function _originalViews(context){jasmineCore.installGlobals();const env=jasmineCore.jasmine.getEnv(),results=[];env.configure({random:false});env.addReporter({specDone:result=>results.push({name:result.fullName,status:result.status,failures:result.failedExpectations.map(item=>item.message)})});await import("../../legacy/celestial/SunRendererOriginalSpecs.mjs");await import("../../legacy/celestial/MoonRendererOriginalSpecs.mjs");await import("../../legacy/celestial/CelestialViewCullingOriginalSpecs.mjs");const final=await env.execute();context.diagnostic(JSON.stringify({celestialViewCases:results.length,passed:results.filter(item=>item.status==="passed").length}));assert.equal(results.length,14);assert.equal(final.overallStatus,"passed",JSON.stringify(results.filter(item=>item.status!=="passed"),null,2));}
it("original solar/lunar capture and conservative shader-view culling",_originalViews);
