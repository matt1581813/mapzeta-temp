import test from 'node:test';
import assert from 'node:assert/strict';
import {Cartesian3,Cartesian4,Ellipsoid,Matrix4,IntersectionTests,Ray} from '@cesium/core';
import {readFileSync} from 'node:fs';
import {PerspectiveCamera,OrthographicCamera,Vector2,Vector3,WebGPUCoordinateSystem} from 'three';
import {CascadedShadowMaps} from '../../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/CascadedShadowMaps.ts';
import {Camera} from '../../../../src/render/scene/Camera.ts';
import {captureCloudParameters} from '../../../../src/render/features/volume/clouds/CloudParameters.ts';
import {CloudFrameCoordinates} from '../../../../src/render/features/volume/clouds/CloudFrameCoordinates.ts';
import {CloudShadowCoordinates,captureCloudShadowConfiguration,cloudShadowProducerPacker} from '../../../../src/render/features/volume/clouds/CloudShadowCoordinates.ts';
import {captureCloudRadianceParameters} from '../../../../src/render/features/volume/clouds/CloudRadianceParameters.ts';

const R=6360000,parameters=captureCloudParameters(),sun=new Vector3(.2242703391677732,.8929558593112737,-.3902981530717727).normalize();
const light={revision:1,solar:true,direction:sun.toArray(),color:[1,1,1],illuminanceLux:100000,moonDirection:[0,1,0],moonColor:[1,1,1],moonIlluminanceLux:0,moonPosition:[0,0,0]};
function setup(radii=new Cartesian3(R,R,R),orthographic=false){
 const camera=new Camera(800,400,{projection:orthographic?{kind:'orthographic',width:10000,near:1,far:400000}:{kind:'perspective',fov:75*Math.PI/180,near:1,far:400000}},new Ellipsoid(radii.x,radii.y,radii.z));
 camera.setView({destination:new Cartesian3(4529893.894855564,2615333.425024031,3638042.815326614),orientation:{heading:.2,pitch:-.3,roll:.1}});
 const coordinates=new CloudFrameCoordinates();coordinates.configure(radii,R,parameters);coordinates.update(camera.frameView);
 const shadow=new CloudShadowCoordinates(captureCloudShadowConfiguration({splitLambda:.6}),R,radii,2200);shadow.update(camera.frameView,light,coordinates);return {camera,coordinates,shadow,radii};
}
test('B=I actual original CSM perspective and orthographic XY/radius/splits agree',()=>{
 for(const orthographic of [false,true]){
  const {camera,shadow,coordinates}=setup(undefined,orthographic),f=camera.frustum,referenceCamera=orthographic?new OrthographicCamera(-f.width/2,f.width/2,f.width/4,-f.width/4,1,400000):new PerspectiveCamera(f.fovy*180/Math.PI,2,1,400000);
  referenceCamera.coordinateSystem=WebGPUCoordinateSystem;referenceCamera.updateProjectionMatrix();referenceCamera.matrixWorld.fromArray(Array.from(camera.frameView.inverseViewMatrix));
  const original=new CascadedShadowMaps({cascadeCount:3,mapSize:new Vector2(512,512),splitLambda:.6});original.update(referenceCamera,sun,699335.4391532628);
  for(let cascade=0;cascade<3;cascade++){
   // Genuine finite projection inversion differs by micrometres from the
   // exact infinite projection intersection;upstream also uses1mm world gates.
   assert.ok(Math.abs(shadow.radii[cascade]-1/original.cascades[cascade].projectionMatrix.elements[0])<.001,JSON.stringify({orthographic,cascade,actual:shadow.radii[cascade],expected:1/original.cascades[cascade].projectionMatrix.elements[0]}));
   assert.ok(Math.abs(shadow.splits[cascade]-original.cascades[cascade].interval.y)<1e-12);
   for(const corner of shadow.cascadeCorners[cascade]){
    const p=new Vector3(corner.x+coordinates.mappedObserver[0],corner.y+coordinates.mappedObserver[1],corner.z+coordinates.mappedObserver[2]).applyMatrix4(original.cascades[cascade].matrix);
    const q=Matrix4.multiplyByVector(Matrix4.fromArray(shadow.values.matrices[cascade]),new Cartesian4(corner.x,corner.y,corner.z,1),new Cartesian4());
    assert.ok(Math.abs(p.x-q.x)<1e-8&&Math.abs(p.y-q.y)<1e-8);
   }
  }
 }
});
test('real Reverse-Z finite corners,nonuniform B,plane/shell contract and inverse matrices',()=>{
 for(const orthographic of [false,true])for(const height of [400,9000,35786000]){
  const radii=Ellipsoid.WGS84.radii,{camera,coordinates,shadow}=setup(radii,orthographic);
  camera.setView({destination:new Cartesian3((R+height)*radii.x/R,0,0),orientation:{direction:new Cartesian3(-1,0,0),up:new Cartesian3(0,0,1)}});coordinates.update(camera.frameView);shadow.update(camera.frameView,{...light,moonIlluminanceLux:2},coordinates);
  assert.ok(shadow.cornersEC.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)&&Number.isFinite(p.z)));assert.equal(shadow.cornersEC[0].z,-1);assert.ok(Math.abs(shadow.cornersEC[4].z+400000)<1e-7);
  for(let source=0;source<2;source++)for(let cascade=0;cascade<3;cascade++){
   const index=source*4+cascade,matrix=Matrix4.fromArray(shadow.values.matrices[index]),inverse=Matrix4.fromArray(shadow.producer.inverseMatrices[index]);
   const identity=Matrix4.multiply(matrix,inverse,new Matrix4());for(let i=0;i<16;i++)assert.ok(Math.abs(identity[i]-Matrix4.IDENTITY[i])<1e-9);
   for(const corner of shadow.cascadeCorners[cascade]){const clip=Matrix4.multiplyByPoint(matrix,corner,new Cartesian3());assert.ok(Math.abs(clip.x)<=1+1e-10&&Math.abs(clip.y)<=1+1e-10);}
   for(const uv of [[-1,-1],[1,1],[0,0]]){
    const origin=Matrix4.multiplyByPoint(inverse,new Cartesian3(...uv,-1),new Cartesian3());for(let i=0;i<3;i++)origin[['x','y','z'][i]]+=coordinates.mappedObserver[i];
    const L=shadow.lightDirections.slice(source*3,source*3+3);assert.ok(Math.abs(origin.x*L[0]+origin.y*L[1]+origin.z*L[2]-(R+3200))<1e-7);
    assert.ok(Cartesian3.magnitude(origin)>=R+3200-1e-7);
   }
  }
  const d=new Cartesian3(100,200,300),P=new Cartesian3(d.x*R/radii.x,d.y*R/radii.y,d.z*R/radii.z),row=shadow.values.depthRow,expected=-(camera.frameView.viewMatrix[2]*d.x+camera.frameView.viewMatrix[6]*d.y+camera.frameView.viewMatrix[10]*d.z);
  assert.ok(Math.abs(row[0]*P.x+row[1]*P.y+row[2]*P.z-expected)<1e-10);
 }
});
test('actual position/rotation/projection changes update mapping;lux amplitude and stable calls do not',()=>{
 const {camera,coordinates,shadow}=setup(Ellipsoid.WGS84.radii);const before=shadow.revision,producer=shadow.producerRevision,corner=shadow.cornersEC[0],bytes=shadow.shadowWriter.bytes;
 assert.equal(shadow.update(camera.frameView,{...light,illuminanceLux:3},coordinates),0);assert.equal(shadow.revision,before);assert.equal(shadow.producerRevision,producer);
 camera.setView({orientation:{heading:.8,pitch:-.4,roll:0}});coordinates.update(camera.frameView);assert.equal(shadow.update(camera.frameView,light,coordinates),1);
 camera.setView({destination:new Cartesian3(6370000,5000,9000)});coordinates.update(camera.frameView);assert.equal(shadow.update(camera.frameView,light,coordinates),1);
 camera.resize(400,400);coordinates.update(camera.frameView);assert.equal(shadow.update(camera.frameView,light,coordinates),1);
 assert.equal(shadow.cornersEC[0],corner);assert.equal(shadow.shadowWriter.bytes,bytes);assert.equal(cloudShadowProducerPacker.getLayout().blockSize,1040);
});
test('shadow configuration rejects unknown numeric ranges once at capture',()=>{for(const input of [{cascadeCount:0},{cascadeCount:5},{resolution:1.2},{rangeECMeters:Infinity},{splitLambda:2}])assert.throws(()=>captureCloudShadowConfiguration(input));});
test('diagnostic:actual GEO Camera and fixed STBN prove the original near-scaled first step misses the whole shell interval',()=>{
 const radii=Ellipsoid.WGS84.radii,B=new Cartesian3(R/radii.x,R/radii.y,R/radii.z),camera=new Camera(16,16);camera.setView({destination:new Cartesian3((R+35786000)/B.x,0,0),orientation:{direction:new Cartesian3(-1,0,0),up:new Cartesian3(0,0,1)}});
 const ray=camera.getPickRay({x:8,y:8}),origin=Cartesian3.multiplyComponents(ray.origin,B,new Cartesian3()),scaled=Cartesian3.multiplyComponents(ray.direction,B,new Cartesian3()),k=Cartesian3.magnitude(scaled),direction=Cartesian3.normalize(scaled,scaled),mappedRay=new Ray(origin,direction);
 const outer=IntersectionTests.rayEllipsoid(mappedRay,new Ellipsoid(R+parameters.maximumHeight,R+parameters.maximumHeight,R+parameters.maximumHeight)),inner=IntersectionTests.rayEllipsoid(mappedRay,new Ellipsoid(R+parameters.minimumHeight,R+parameters.minimumHeight,R+parameters.minimumHeight));
 const near=outer.start,far=inner.start,extent=far-near,p=captureCloudRadianceParameters().packed,jitter=readFileSync('artifacts/migration/cloudForkReference/assets/core/stbn.bin')[8+8*128]/255,firstStep=p[1]+(p[3]-1)*near,firstDistance=firstStep*jitter*2;
 const proof={ecefPosition:[camera.positionWC.x,camera.positionWC.y,camera.positionWC.z],direction:[ray.direction.x,ray.direction.y,ray.direction.z],k,near,far,extent,jitter,firstStep,firstDistance,missesEntireInterval:firstDistance>extent};console.log('GEO_FIRST_STEP_DIAGNOSTIC '+JSON.stringify(proof));assert.equal(proof.missesEntireInterval,true);
});
