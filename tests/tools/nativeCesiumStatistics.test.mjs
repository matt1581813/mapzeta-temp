import {it} from 'node:test';
import assert from 'node:assert/strict';
import {summarizeNativeCesium} from '../../tools/performance/summarizeNativeCesium.mjs';

/** The native scene can enter early and return much later;never reuse the entry clock as a completed-render interval. */
it('native reference cadence uses actual Scene.render returns and does not invent GPU submit metrics',()=>{const data={frameCount:2,columns:18,timestampColumn:4,objectOffset:5,frames:new Array(36).fill(0),names:['createTexture'],counts:[1],overflow:false,intervalClock:'native Scene.render return'};data.frames[0]=0;data.frames[1]=5;data.frames[4]=5;data.frames[5]=1;data.frames[18]=44;data.frames[19]=54;data.frames[22]=98;const value=summarizeNativeCesium(data);assert.equal(value.interval.maximum,93);assert.equal(value.fps,1000/93);assert.equal(value.renderCpuWall.mean,29.5);assert.equal(value.objects[0].perFrame.mean,.5);assert.equal('submitWall' in value,false);assert.equal(value.intervalClock,data.intervalClock);});
/** Missing successful rows must fail an offline comparison rather than silently becoming zero-cost native frames. */
it('native reference statistics reject incomplete and overflowing records',()=>{const data={frameCount:1,columns:18,timestampColumn:4,objectOffset:5,frames:[],names:[],counts:[],overflow:false};assert.throws(()=>summarizeNativeCesium(data),/Incomplete/);assert.throws(()=>summarizeNativeCesium({...data,frameCount:0,overflow:true}),/Incomplete/);});
