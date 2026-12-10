import runtime,{configureHdrPerformance,beginHdrPerformancePhase,stopHdrPerformancePhase,exportHdrPerformancePhase,getHdrPerformanceSnapshot} from '/legacyFixture/installedHdrPerformanceProbe.js';
import {readPublishedImageryCoverage} from '../optimizedCesium/readPublishedImageryCoverage.mjs';
export {configureHdrPerformance,beginHdrPerformancePhase,stopHdrPerformancePhase,exportHdrPerformancePhase};
const backend=runtime._scene._renderContext.renderBackend,destroy=runtime._destroy;
/** Observe ordinary completed teardown before the normal main decoder closes this Worker.
 * @returns {void} Preserves original destruction. @throws Original teardown failure.
 */
runtime._destroy=function(){const post=this._post;this._post=function(type,payload,transfer){if(type==='runtime.destroyed')globalThis.postMessage({__optimizedFinal:true,state:{registry:runtime.webgpuShaderSystem.resourceRegistry.resourceCount,backendReady:backend.ready,shaderSystemDestroyed:runtime.webgpuShaderSystem.isDestroyed(),runtimeState:this._state,serial:backend.frameSubmissionSerial}});return post.call(this,type,payload,transfer);};try{return destroy.call(this);}finally{this._post=post;}};
/** Inspect original coarse readiness and true published identities only at loading/phase boundaries.
 * @returns {object} Actual layers,publication,camera,dimensions,errors and native serial;no frame is driven.
 * @throws Actual malformed original ownership or unavailable Scene state.
 */
export function inspect(){const scene=runtime._scene,layers=[],facts=[];for(let index=0;index<scene.globe.imageryLayers.length;index++){const layer=scene.globe.imageryLayers.get(index);layers.push(layer);let textures=0;for(const key in layer._imageryCache){const image=layer._imageryCache[key];if(image.texture||image.textureWebMercator)textures++;}facts.push({show:layer.show,textures,alpha:layer.alpha});}const original=getHdrPerformanceSnapshot(),publication=readPublishedImageryCoverage(scene.globe._surface._tilesToRender,layers),position=scene.camera.positionWC,direction=scene.camera.directionWC;return {original,legacyReady:scene.globe.tilesLoaded&&layers.length===100&&facts.every(layer=>layer.show&&layer.textures>0),publication,layers:facts,camera:{position:[position.x,position.y,position.z],direction:[direction.x,direction.y,direction.z]},requestRenderMode:scene.requestRenderMode,serial:backend.frameSubmissionSerial};}
