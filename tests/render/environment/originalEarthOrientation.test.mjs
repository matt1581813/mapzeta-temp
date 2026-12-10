import assert from 'node:assert/strict';
import {it} from 'node:test';
import {DeveloperError,Cartesian3,Matrix3,Matrix4} from '@cesium/core';
import jasmineCore from 'jasmine-core';

/** Run all original EOP/XYS/ICRF cases with unchanged STK,leap-second,time-boundary and error assertions.
 * @param {import('node:test').TestContext} context Actual Node report sink.
 * @returns {Promise<void>} All24 original cases pass against the new production modules.
 * @throws {Error} Missing product,changed case count or any original failed expectation.
 */
async function _originalSpecs(context){jasmineCore.installGlobals();const env=jasmineCore.jasmine.getEnv(),results=[];env.configure({random:false});env.addReporter({specDone:result=>results.push({name:result.fullName,status:result.status,failures:result.failedExpectations.map(value=>value.message)})});beforeEach(()=>{jasmine.addMatchers({toEqualEpsilon:()=>({compare:(actual,expected,epsilon)=>({pass:typeof actual==='number'?Math.abs(actual-expected)<=epsilon:actual instanceof Cartesian3?Cartesian3.equalsEpsilon(actual,expected,epsilon):actual instanceof Matrix4?Matrix4.equalsEpsilon(actual,expected,epsilon):Matrix3.equalsEpsilon(actual,expected,epsilon)})}),toThrowDeveloperError:()=>({compare:actual=>{try{actual();return {pass:false};}catch(error){return {pass:error instanceof DeveloperError};}}})});});await import('../../legacy/astronomy/EarthOrientationParametersOriginalSpecs.mjs');await import('../../legacy/astronomy/Iau2006XysDataOriginalSpecs.mjs');await import('../../legacy/astronomy/IcrfFixedTransformsOriginalSpecs.mjs');const final=await env.execute();context.diagnostic(JSON.stringify({originalEarthOrientationCases:results.length,passed:results.filter(result=>result.status==='passed').length}));assert.equal(results.length,24);assert.equal(final.overallStatus,'passed',JSON.stringify(results.filter(result=>result.status!=='passed'),null,2));}
it('original Cesium EOP,XYS and precise ICRF-fixed transformations',_originalSpecs);
