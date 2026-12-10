import test from 'node:test';
import assert from 'node:assert/strict';
import {assertCloudStorageReference} from '../../tests/browser/cloudStorage/assertCloudStorageReference.mjs';
/** These records test only the host/fixture assertion; they are never reported as GPU output. */
test('reference admission retains legitimate NaN/Infinity while requiring actual finite sampling lanes',()=>{
 const floats=new Float32Array([.5,0,NaN,Infinity,-Infinity,-2]),words=new Uint32Array(floats.buffer),before=words.slice();
 assert.deepEqual(assertCloudStorageReference(words),{finite:3,nonfinite:3,finiteNonzero:2});assert.deepEqual(words,before);
});
/** Empty or all-zero buffers cannot be mistaken for an old shader reference. */
test('empty, unwritten and entirely nonfinite references are rejected',()=>{
 assert.throws(()=>assertCloudStorageReference(new Uint32Array()));assert.throws(()=>assertCloudStorageReference(new Uint32Array(16)));
 assert.throws(()=>assertCloudStorageReference(new Uint32Array(new Float32Array([NaN,Infinity]).buffer)));
});
