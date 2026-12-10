import assert from 'node:assert/strict';
import {realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {Viewer,Cartesian3 as sdkCartesian,Matrix4 as SdkMatrix4} from 'mapzeta';
import {Cartesian3,Matrix4} from '@cesium/core';

/** Verify native Node resolution and math against the independent consumer's actual installation.
 * @returns {Promise<void>} Actual resolution records written to stdout.
 * @throws {Error} An import escaping this installation or an incorrect public math result.
 */
export async function main(){
  const installation=await realpath(resolve('node_modules')),dependencies=[];
  for(const name of ['mapzeta','@cesium/core','earcut','mersenne-twister','urijs','@xmldom/xmldom']){
    const path=await realpath(fileURLToPath(import.meta.resolve(name))),within=relative(installation,path);
    assert.ok(within!==''&&!isAbsolute(within)&&!within.startsWith('..'+sep)&&within!=='..',`Dependency escaped consumer: ${name}: ${path}`);
    dependencies.push({name,path});
  }
  assert.equal(typeof Viewer.create,'function');
  const ecef=Cartesian3.fromDegrees(0,0,0),sdkEcef=sdkCartesian.fromDegrees(0,0,0);
  assert.deepEqual([ecef.x,ecef.y,ecef.z],[6378137,0,0]);
  assert.deepEqual([sdkEcef.x,sdkEcef.y,sdkEcef.z],[6378137,0,0]);
  assert.notEqual(Matrix4,SdkMatrix4);
  process.stdout.write(JSON.stringify({status:'passed',dependencies,ecef,sameMatrixConstructor:Matrix4===SdkMatrix4})+'\n');
}
await main();
