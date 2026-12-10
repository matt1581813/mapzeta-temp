import {it} from 'node:test';
import assert from 'node:assert/strict';
import {CloudLayers} from '../../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/CloudLayers.ts';
import {createCloudLayerUniforms,updateCloudLayerUniforms} from '../../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/uniforms.ts';
import {captureCloudParameters} from '../../../../src/render/features/volume/clouds/CloudParameters.ts';

/** Compare the real candidate capture to the real fixed upstream uniform preparation,including zero-height/negative-altitude custom layers. */
it('matches original four-layer packing and active min/max semantics',()=>{
 const variants=[undefined,[{altitude:0,height:1},{altitude:2,height:1},{altitude:4,height:1},{altitude:6,height:1}],[{altitude:0,height:3},{altitude:2,height:1},{altitude:4,height:2},{altitude:6,height:1}],[{altitude:0,height:3},{altitude:2,height:0},{altitude:4,height:4},{altitude:6,height:1}],[{altitude:-20,height:2,shadow:true},{altitude:99,height:0,shadow:true},{altitude:-40,height:3},{channel:'b'}]];
 for(const layers of variants){const source=layers===undefined?CloudLayers.DEFAULT.clone():new CloudLayers(layers),uniforms=createCloudLayerUniforms();updateCloudLayerUniforms(uniforms,source);const actual=captureCloudParameters(layers===undefined?{}:{layers});
  const rows=[uniforms.minLayerHeights.value,uniforms.maxLayerHeights.value,uniforms.densityScales.value,uniforms.shapeAmounts.value,uniforms.shapeDetailAmounts.value,uniforms.weatherExponents.value,uniforms.shapeAlteringBiases.value,uniforms.coverageFilterWidths.value,uniforms.densityProfile.expTerms.value,uniforms.densityProfile.exponents.value,uniforms.densityProfile.linearTerms.value,uniforms.densityProfile.constantTerms.value];
  for(let i=0;i<rows.length;i++)assert.deepEqual(actual.packed.slice(i*4,i*4+4),rows[i].toArray());
  assert.deepEqual(actual.packed.slice(76,79),uniforms.minIntervalHeights.value.toArray());assert.deepEqual(actual.packed.slice(80,83),uniforms.maxIntervalHeights.value.toArray());assert.equal(actual.minimumHeight,uniforms.minHeight.value);assert.equal(actual.maximumHeight,uniforms.maxHeight.value);assert.equal(actual.packed[74],uniforms.shadowTopHeight.value);assert.deepEqual(actual.packed.slice(84,88),uniforms.shadowLayerMask.value.toArray());
 }
});
/** Retain all three original CloudLayers interval expectation identities;test the production capture directly. */
it('retains original intervals/intersection/union assertions',()=>{
 for(const [layers,min,max]of [
 [[{altitude:0,height:1},{altitude:2,height:1},{altitude:4,height:1},{altitude:6,height:1}],[1,3,5],[2,4,6]],
 [[{altitude:0,height:3},{altitude:2,height:1},{altitude:4,height:2},{altitude:6,height:1}],[3,0,0],[4,0,0]],
 [[{altitude:0,height:3},{altitude:2,height:0},{altitude:4,height:4},{altitude:6,height:1}],[3,0,0],[4,0,0]]]){const actual=captureCloudParameters({layers});assert.deepEqual(actual.packed.slice(76,79),min);assert.deepEqual(actual.packed.slice(80,83),max);}
});
/** Entry capture owns immutable values and rejects actual malformed external numbers without altering the original data. */
it('captures once,detaches input and validates only at the receiving boundary',()=>{const input={coverage:.3,layers:[{altitude:750,height:650,densityProfile:{linearTerm:.6}}]},state=captureCloudParameters(input);input.layers[0].altitude=900;input.layers[0].densityProfile.linearTerm=.1;assert.equal(state.packed[0],750);assert.equal(state.packed[40],.6);assert.equal(state.packed.length,96);assert.throws(()=>captureCloudParameters({coverage:NaN}),TypeError);assert.throws(()=>captureCloudParameters({layers:[{height:-1}]}),TypeError);assert.throws(()=>captureCloudParameters({layers:[{channel:'xyz'}]}),TypeError);});
