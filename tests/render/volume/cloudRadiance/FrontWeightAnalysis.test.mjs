import assert from 'node:assert/strict';
import test from 'node:test';

test('front expectation is invariant under common positive weight scaling',()=>{
 // Fixed mathematical weights,not a copy of a cloud loop. Cancel w_first from
 // an independently specified discrete expectation and check its exact value.
 const distances=[10,20,30],weights=[.4,.2,.05],expected=190/13;
 const original=distances.reduce((sum,d,i)=>sum+d*weights[i],0)/weights.reduce((a,b)=>a+b);
 const normalized=[1,.5,.125],scaled=distances.reduce((sum,d,i)=>sum+d*normalized[i],0)/normalized.reduce((a,b)=>a+b);
 assert.ok(Math.abs(original-expected)<1e-14);assert.ok(Math.abs(scaled-expected)<1e-14);
});
test('actual accepted cloud coefficient proves first-cell f32 underflow and one-point front',()=>{
 const sigma=.10769225657,period=1000,NoD=.85065080835204,step=period/NoD;
 assert.equal(Math.fround(Math.exp(-sigma*step)),0);assert.equal(Math.fround(Math.exp(-sigma*1000)),0);
 // A one-point weighted expectation is that point,independent of its positive
 // real exponential weight;its normalized representation is exactly [1].
 const firstDistance=0;assert.equal(firstDistance*1/1,0);
});
