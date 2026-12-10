import {createHdrViewer} from '/legacyFixture/createHdrViewer.js';
import {createHundredLayerViewer} from './createHundredLayerViewer.mjs';
import * as Cesium from 'cesium';

const lifecycle=[];let config;
/** Record document events only;there is no per-frame visibility check or replacement frame driver. */
function _lifecycle(event){lifecycle.push({event:event.type,at:performance.now(),visibility:document.visibilityState,focus:document.hasFocus()});}
document.addEventListener('visibilitychange',_lifecycle);addEventListener('focus',_lifecycle);addEventListener('blur',_lifecycle);addEventListener('pagehide',_lifecycle);addEventListener('pageshow',_lifecycle);

/** Initialize the original archived public fixture against verified actual formal Worker bytes.
 * Modification: Codex,2026-11-01;select the separately frozen original100 setup without changing the archived20 fixture.
 * @param {object} value Original local20 setup or scenario=original-hundred with ten URLs,WebMercator8 and per-layer alpha,plus extent and label.
 * @returns {Promise<object>} Main-page creation facts after the actual Worker initialization promise.
 * @throws {Error} Original Viewer/Worker initialization failure.
 */
async function initialize(value){config=value;phase('初始化');globalThis.viewer=value.scenario==='original-hundred'?createHundredLayerViewer(value):createHdrViewer(value);await viewer.cesiumWidget._sceneWorkerReadyPromise;return inspect();}
/** Update the retained label only at test boundaries. @param {string} name Actual test phase. @returns {void} Changes text only. */
function phase(name){const setup=config?.scenario==='original-hundred'?'100层 · WebMercator8 · 10服务×10副本\n无光照/大气关闭 · HDR Off · AA Off':'20层 · Geographic2 · 同一URL/本地源\nstandard · 兼容显示/HDR Off · AA Off';document.getElementById('testStatus').textContent=(config?.testName??'旧优化Cesium正式Worker')+'\n'+setup+'\n'+(config?.width??0)+'×'+(config?.height??0)+' · '+name;}
/** Inspect actual presentation and document events outside measurement. @returns {object} Real canvas and main-state facts. @throws {Error} Missing actual Viewer/canvas. */
function inspect(){const canvas=viewer.canvas;return {presentation:{width:canvas.width,height:canvas.height,clientWidth:canvas.clientWidth,clientHeight:canvas.clientHeight,devicePixelRatio,visibility:document.visibilityState},lifecycle:[...lifecycle],layers:viewer.imageryLayers.length,useDefaultRenderLoop:viewer.useDefaultRenderLoop};}
/** Set alpha through the original public handles. @param {number} alpha Admitted fixture alpha. @returns {void} Original bridge sends the changes. @throws {Error} Original layer failure. */
function setAlpha(alpha){for(let index=0;index<viewer.imageryLayers.length;index++)viewer.imageryLayers.get(index).alpha=alpha;}
/** Restore actual original per-layer alphas after the functional all-zero probe.
 * @returns {void} Original public handles send ordered changes;the host separately awaits publication.
 * @throws {Error} Original layer update failure.
 */
function restoreAlpha(){for(let index=0;index<viewer.imageryLayers.length;index++)viewer.imageryLayers.get(index).alpha=index===0?(config.firstLayerAlpha??config.layerAlpha):config.layerAlpha;}
/** Apply the common geodetic camera through the original public constructor. @param {number} longitude Degrees. @param {number} latitude Degrees. @param {number} altitude Ellipsoid metres. @returns {void} Original Camera update is sent by its existing bridge. @throws {Error} Original Camera failure. */
function setCamera(longitude,latitude,altitude){viewer.camera.setView({destination:Cesium.Cartesian3.fromDegrees(longitude,latitude,altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}});}
/** Destroy the actual formal viewer. @returns {object} Original destruction and DOM canvas removal. @throws {Error} Original teardown failure. */
function destroy(){viewer.destroy();return {destroyed:viewer.isDestroyed(),canvasCount:document.querySelectorAll('#cesiumContainer canvas').length};}

globalThis.optimizedCesium={initialize,phase,inspect,setAlpha,restoreAlpha,setCamera,destroy};performance.mark('optimizedCesium.main.identity');
