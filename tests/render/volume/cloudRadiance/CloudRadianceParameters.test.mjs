import test from 'node:test';
import assert from 'node:assert/strict';
import {captureCloudRadianceParameters} from '../../../../src/render/features/volume/clouds/CloudRadianceParameters.ts';
import {cloudShadowPacker,cloudRadianceCode} from '../../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import {defaults} from '../../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/qualityPresets.ts';
test('native144B controls preserve actual immutable fork quality defaults',()=>{
 const p=captureCloudRadianceParameters().packed;assert.equal(p.length*4,144);assert.equal(p[0],defaults.clouds.maxIterationCount);assert.equal(p[1],defaults.clouds.minStepSize);assert.equal(p[2],defaults.clouds.maxStepSize);assert.equal(p[7],defaults.clouds.maxIterationCountToSun);assert.equal(p[8],defaults.clouds.maxIterationCountToGround);assert.equal(p[13],defaults.clouds.multiScatteringOctaves);assert.equal(p[24],defaults.shadow.maxIterationCount);assert.equal(p[25],defaults.shadow.minStepSize);assert.equal(p[26],defaults.shadow.maxStepSize);assert.equal(p[31],defaults.clouds.minSecondaryStepSize);assert.equal(p[32],defaults.clouds.secondaryStepScale);assert.ok(Object.isFrozen(p));assert.throws(()=>{p[0]=1;});
});
test('original fractional counts are rejected before f32 conversion',()=>{for(const name of ['maxIterationCount','maxIterationCountToSun','maxIterationCountToGround','multiScatteringOctaves','shadowSampleCount','bsmMaxIterationCount'])assert.throws(()=>captureCloudRadianceParameters({[name]:1+1e-8}),RangeError);assert.equal(captureCloudRadianceParameters({maxIterationCount:0}).packed[0],0);});
test('invalid integration/phase controls are rejected only at capture',()=>{for(const input of [{minStepSize:0},{minTransmittance:1},{multiScatteringOctaves:13},{shadowSampleCount:17},{powder:'yes'},{powderExponent:Infinity}])assert.throws(()=>captureCloudRadianceParameters(input));});
test('complete source unifies declarations and real shadow ABI alignment',()=>{
 assert.equal(cloudShadowPacker.getLayout().blockSize,640);
 const declarations=[...cloudRadianceCode.matchAll(/@group\((\d+)\)\s+@binding\((\d+)\)\s+var[^;]+;/g)],keys=declarations.map(m=>m[1]+':'+m[2]);assert.equal(new Set(keys).size,keys.length);
 assert.ok(declarations.some(m=>m[1]==='1'&&m[2]==='1'&&m[0].includes('atmosphere')));assert.ok(declarations.some(m=>m[1]==='2'&&m[2]==='10'&&m[0].includes('cloudBeerShadow')));assert.ok(cloudRadianceCode.includes('textureLoad(cloudBeerShadow'));
});
