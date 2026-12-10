import assert from "node:assert/strict";
import {it} from "node:test";
import jasmineCore from "jasmine-core";
import {Math as CesiumMath} from "@cesium/core";

/** @private Original epsilon matcher semantics for scalar/native math results, never an implementation of tiling. */
function epsilonEquals(actual,expected,epsilon){if(typeof actual==="number"&&typeof expected==="number")return CesiumMath.equalsEpsilon(actual,expected,epsilon,epsilon);if(typeof actual?.equalsEpsilon==="function")return actual.equalsEpsilon(expected,epsilon);return false;}

it("executes 15 original tile cases, 19 WebMercator behaviors and 7 tile retirement cases",async context=>{
  jasmineCore.installGlobals();const jasmine=jasmineCore.jasmine,env=jasmine.getEnv(),results=[];env.configure({random:false});
  /** Only assertion adapters are added; all tiling/tree calls import the production TS modules. */
  jasmineCore.beforeEach(()=>jasmine.addMatchers({toEqualEpsilon:()=>({compare:(actual,expected,epsilon)=>({pass:epsilonEquals(actual,expected,epsilon)})}),toThrowDeveloperError:()=>({compare:actual=>{try{actual();return {pass:false};}catch(error){return {pass:error?.name==="DeveloperError"};}}})}));
  env.addReporter({specDone:result=>results.push({name:result.fullName,status:result.status,failures:result.failedExpectations.map(f=>f.message)})});
  await import("../../legacy/quadtree/quadtreeTileOriginalSpecs.mjs");await import("../../legacy/quadtree/webMercatorOriginalSpecs.mjs");
  await import("../../legacy/quadtree/tileReplacementOriginalSpecs.mjs");
  const final=await env.execute();context.diagnostic(JSON.stringify({originalSpecs:results.length,passed:results.filter(x=>x.status==="passed").length}));
  assert.equal(results.length,41);assert.equal(final.overallStatus,"passed",JSON.stringify(results.filter(x=>x.status!=="passed"),null,2));
});
