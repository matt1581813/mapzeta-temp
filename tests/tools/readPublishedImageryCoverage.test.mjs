import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readPublishedImageryCoverage} from '../browser/optimizedCesium/readPublishedImageryCoverage.mjs';

/** Build a small identity graph at the external original-Cesium inspection boundary.
 * @returns {{layers:object[],images:{imageryLayer:object}[],tile:{x:number,y:number,level:number,data:{imagery:{readyImagery:object}[],_webgpuDrawData:{_publishedImagery:Set<object>}}}} Two layers each with two required images in one terrain tile.
 * @throws {never} No native or product object is created.
 */
function _fixture(){const layers=[{},{}],images=[{imageryLayer:layers[0]},{imageryLayer:layers[0]},{imageryLayer:layers[1]},{imageryLayer:layers[1]}];return {layers,images,tile:{x:0,y:0,level:0,data:{imagery:images.map(readyImagery=>({readyImagery})),_webgpuDrawData:{_publishedImagery:new Set(images)}}}};}

test('multiple required imagery tiles per layer are complete by identity,not count equality',()=>{
  const {layers,tile}=_fixture(),result=readPublishedImageryCoverage([tile],layers);
  assert.equal(result.complete,true);assert.equal(result.tiles[0].published,4);assert.equal(result.tiles[0].coveredLayers,2);
});
test('equal published count cannot conceal a missing image replaced with a stale identity',()=>{
  const {layers,images,tile}=_fixture();tile.data._webgpuDrawData._publishedImagery.delete(images[0]);tile.data._webgpuDrawData._publishedImagery.add({imageryLayer:layers[0]});
  const result=readPublishedImageryCoverage([tile],layers);assert.equal(result.complete,false);assert.equal(result.tiles[0].missing,1);assert.equal(result.tiles[0].published,4);
});
test('one omitted layer cannot be replaced by more images from another layer',()=>{
  const {layers,tile}=_fixture(),image={imageryLayer:layers[0]};tile.data.imagery=[{readyImagery:image}];tile.data._webgpuDrawData._publishedImagery=new Set([image]);
  assert.equal(readPublishedImageryCoverage([tile],layers).complete,false);
});
test('pending replacement,unpublished terrain and an empty selection remain incomplete',()=>{
  const {layers,tile}=_fixture();tile.data.imagery[0].loadingImagery={};assert.equal(readPublishedImageryCoverage([tile],layers).complete,false);
  assert.equal(readPublishedImageryCoverage([{x:0,y:0,level:0}],layers).complete,false);assert.equal(readPublishedImageryCoverage([],layers).complete,false);
});
test('an extra published identity is not silently accepted',()=>{
  const {layers,tile}=_fixture();tile.data._webgpuDrawData._publishedImagery.add({imageryLayer:layers[0]});assert.equal(readPublishedImageryCoverage([tile],layers).complete,false);
});
