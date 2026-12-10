import {before,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {Matrix4,Cartesian3,FixedFrameTransforms} from '@cesium/core';
import * as sdk from '../../dist/mapzeta.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
let protocol;

// Compile the actual schema with its real external math dependency. The separately built SDK
// supplies the other real Matrix4 constructor;no matrix imitation or copied validation is used.
before(async()=>{
  const output=resolve(root,'.tmp/.build/modelMatrixPackageInterop/modelProtocol.mjs');
  await mkdir(resolve(root,'.tmp/.build/modelMatrixPackageInterop'),{recursive:true});
  await build({absWorkingDir:root,entryPoints:['src/shared/protocol/ModelProtocol.ts'],outfile:output,bundle:true,packages:'external',platform:'node',format:'esm',target:'node22'});
  protocol=await import(pathToFileURL(output).href);
});

test('the current model-transform boundary accepts the pinned math package Matrix4 control',()=>{
  const matrix=FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(105,30,123.456789));
  const result=protocol.readModelTransformPatch({modelMatrix:matrix});
  assert.equal(result.modelMatrix.length,16);
  for(let index=0;index<16;index++)assert.equal(result.modelMatrix[index],matrix[index]);
});

test('the actual model-transform boundary accepts an equally valid Matrix4 from the independent SDK math copy',()=>{
  const matrix=sdk.Transforms.eastNorthUpToFixedFrame(sdk.Cartesian3.fromDegrees(105,30,123.456789));
  assert.equal(matrix instanceof Matrix4,false,'This must exercise the real constructor-identity boundary');
  const result=protocol.readModelTransformPatch({modelMatrix:matrix});
  assert.equal(result.modelMatrix.length,16);
  for(let index=0;index<16;index++)assert.equal(result.modelMatrix[index],matrix[index]);
});
