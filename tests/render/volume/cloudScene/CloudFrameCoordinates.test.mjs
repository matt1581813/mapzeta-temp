import test from 'node:test';
import assert from 'node:assert/strict';
import {Cartesian3,Ellipsoid,Cartesian4,Matrix4} from '@cesium/core';
import {Camera} from '../../../../src/render/scene/Camera.ts';
import {CloudFrameCoordinates} from '../../../../src/render/features/volume/clouds/CloudFrameCoordinates.ts';
import {captureCloudParameters} from '../../../../src/render/features/volume/clouds/CloudParameters.ts';
import {worldCases} from '../../../fixtures/cloudSceneInputs/scenarios.mjs';

test('actual Camera global mapping, stable storage, rotation and projection revisions',()=>{
 const coordinates=new CloudFrameCoordinates(),parameters=captureCloudParameters(),radius=parameters.packed[75],camera=new Camera(800,400);
 coordinates.configure(Ellipsoid.WGS84.radii,radius,parameters);const packed=coordinates.packed,observer=coordinates.mappedObserver;
 for(const item of worldCases(radius)){
  camera.setView({destination:new Cartesian3(...item.points[0])});assert.equal(coordinates.update(camera.frameView),true);
  for(let i=0;i<3;i++)assert.ok(Math.abs(observer[i]-item.mapped[i])<1e-8);
  assert.ok(Math.abs(coordinates.packed[7]-item.height)<1e-6);
  for(let i=0;i<3;i++){const raw=item.mapped[i]*Math.fround(parameters.packed[52+i]);assert.ok(Math.abs(packed[16+i]-(raw-Math.floor(raw)))<3e-8);}
  assert.equal(coordinates.update(camera.frameView),false);const version=coordinates.positionRevision,phase=packed.slice(16,24);
  camera.setView({orientation:{heading:.3,pitch:-.4,roll:.1}});coordinates.update(camera.frameView);assert.equal(coordinates.positionRevision,version);assert.deepEqual(packed.slice(16,24),phase);
  for(const projection of [{kind:'orthographic',width:1000,near:1,far:1e8},{kind:'perspective',near:1,far:1e8,fov:1}]){
   camera.setProjection(projection);coordinates.update(camera.frameView);const v=new Cartesian4(0,0,-1000,1),clip=Matrix4.multiplyByVector(camera.frameView.projection,v,new Cartesian4()),back=Matrix4.multiplyByVector(camera.frameView.inverseProjection,clip,new Cartesian4());assert.ok(Math.abs(back.z/back.w+1000)<1e-6);
  }
  assert.equal(coordinates.packed,packed);assert.equal(coordinates.mappedObserver,observer);
 }
});
test('mapped direction k exactly reconstructs independently mapped ECEF displacement',()=>{
 const c=new CloudFrameCoordinates(),radii=Ellipsoid.WGS84.radii,R=6360000;c.configure(radii,R,captureCloudParameters());
 const mapped=new Float64Array(4),length=3e6,direction=[.6,0,.8];c.mapDirection(direction,mapped);
 for(let i=0;i<3;i++)assert.ok(Math.abs(mapped[i]*mapped[3]*length-direction[i]*length*R/[radii.x,radii.y,radii.z][i])<1e-8);
 assert.ok(Math.abs(Math.hypot(...mapped.slice(0,3))-1)<1e-14);
});
test('configuration ingress rejects unsupported dimensions without frame checks',()=>{const c=new CloudFrameCoordinates();assert.throws(()=>c.configure(new Cartesian3(1,0,1),1,captureCloudParameters()));});
