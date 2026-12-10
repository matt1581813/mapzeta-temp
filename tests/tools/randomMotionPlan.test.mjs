import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {createRandomMotionPlan} from '../browser/performance/createRandomMotionPlan.mjs';

test('ten-minute seeded path equals the frozen original execution',async()=>{
 // The project runner executes bundled tests from .tmp/.build with the project root as cwd.
 const fixture=JSON.parse(await readFile('tests/fixtures/performance/randomMotionPlan.json','utf8'));
 assert.deepEqual(createRandomMotionPlan(fixture.config),fixture.expected);
});
test('original path rejects a window shorter than its initial static segment',()=>{
 assert.throws(()=>createRandomMotionPlan({durationMs:5999,seed:20261024,longitude:105,latitude:25,altitude:10000000}),/at least six seconds/);
});
