import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,startServer,closeServer,runNode} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';

/** Run bounded,real-Worker homogeneous volume checks;retain every failing run.
 * @param {string} configPath Product staging,Chrome and test evidence paths.
 * @returns {Promise<void>} Analytic pixels,lifecycle,counters and default-Worker verification.
 * @throws {Error} Build,native,analytic or lifecycle assertion failure.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(resolve(projectRoot,configPath),'utf8'));
 const output=resolve(projectRoot,config.tests.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));
 await mkdir(output,{recursive:true});
 const report={status:'running',scope:'Homogeneous-volume foundation,actual Viewer/Scene Worker;no atmosphere/TAA/performance claim',cases:[],errors:[],formalWorkerReplaced:false};
 let host,browser,page,watchdog;
 try{
  await runNode(['--max-old-space-size=2048','tools/build.mjs',configPath],{NODE_OPTIONS:'--max-old-space-size=2048'});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'volumeFoundation/sceneWorker':'tests/browser/volumeFoundation/sceneWorker.ts','volumeFoundation/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true});
  const sources=[];for(const path of [...Object.keys(built.metafile.inputs),configPath,'tools/runVolumeFoundationAcceptance.mjs','tests/browser/volumeFoundation/index.html']){const bytes=await readFile(resolve(projectRoot,path));sources.push({path,sha256:createHash('sha256').update(bytes).digest('hex')});}
  await writeFile(resolve(output,'sources.json'),JSON.stringify(sources,null,2));await writeFile(resolve(output,'buildMetadata.json'),await readFile(resolve(projectRoot,config.build.metadataPath)));
  host=await startServer('127.0.0.1',0,config.build.outputDirectory);
  browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true,args:['--enable-unsafe-webgpu','--js-flags=--max-old-space-size=2048']});
  watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);
  page=await browser.newPage({viewport:{width:640,height:360},deviceScaleFactor:1});page.on('pageerror',error=>report.errors.push(error.message));
  await page.goto(host.url+'/tests/browser/volumeFoundation/index.html');await page.waitForFunction(()=>window.initialize!==undefined);await page.evaluate(()=>initialize());
  report.baseline=await page.evaluate(()=>probe('capture'));const baselinePng=await page.locator('canvas').screenshot();
  await page.evaluate(()=>probe('failVolume'));
  report.preparationFailure=await page.evaluate(async()=>{await viewer.scene.configureEnvironment({volumes:[box()]});for(let i=0;i<900;i++){const state=await viewer.inspect();if(state.environment.status==='failed')return state.environment;await new Promise(requestAnimationFrame);}throw new Error('Preparation failure did not publish');});
  assert.match(report.preparationFailure.error,/Injected volume preparation failure/);
  report.failedResources=await page.evaluate(()=>probe('state'));assert.deepEqual(report.failedResources.resources,report.baseline.resources);
  assert.ok((await page.locator('canvas').screenshot()).equals(baselinePng));
  report.expectedPreparationEvents=await page.evaluate(()=>errors.splice(0));
  await page.evaluate(()=>setVolumes([]));
  await page.evaluate(async()=>{await probe('holdVolume');await viewer.scene.configureEnvironment({volumes:[box()]});});
  await page.evaluate(async()=>{for(let i=0;i<900;i++){const state=await probe('state');if(state.held)return;await new Promise(requestAnimationFrame);}throw new Error('Native volume preparation was never held');});
  await page.evaluate(async()=>{await viewer.scene.configureEnvironment({volumes:[box(6378137,.2)]});await probe('releaseVolume');await readyEnvironment();});
  await _pixel(page,report,'latest numeric configuration during native preparation',Math.exp(-2));
  await page.evaluate(()=>setVolumes([box()]));await _pixel(page,report,'10m absorption',Math.exp(-1));
  report.before=await page.evaluate(()=>probe('state'));report.after=await page.evaluate(()=>probe('frames',48));
  for(const name of ['textures','views','groups','writes'])assert.equal(report.after.counts[name],report.before.counts[name],'stable '+name);
  // A real frame may arrive between the host's state and arm messages. Join
  // counters to the actual accepted serial delta rather than assuming no gap.
  const stableFrames=report.after.serial-report.before.serial;assert.ok(stableFrames>=48);
  assert.equal(report.after.counts.submits-report.before.counts.submits,stableFrames);assert.equal(report.after.counts.passes-report.before.counts.passes,stableFrames*4);
  await page.evaluate(async()=>{await viewer.camera.setView({destination:{x:6378137,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}});});await _pixel(page,report,'camera inside,5m',Math.exp(-.5));
  await page.evaluate(()=>viewer.camera.setView({destination:{x:6378137-10,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}}));await _pixel(page,report,'camera beyond volume',1);
  await page.evaluate(async()=>{await viewer.camera.setView({destination:{x:6378137+30,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}});await viewer.camera.setProjection({kind:'orthographic',width:30,near:.1,far:1000});});await _pixel(page,report,'parallel orthographic centre',Math.exp(-1));
  await page.evaluate(()=>setVolumes([box(6378137,0)]));await _pixel(page,report,'zero extinction',1);
  await page.evaluate(()=>setVolumes([{...box(),show:false}]));await _pixel(page,report,'hidden volume',1);
  await page.evaluate(()=>setVolumes([box(6378137,.1),box(6378137,.2)]));await _pixel(page,report,'overlap sums extinction',Math.exp(-3));
  await page.evaluate(()=>setVolumes([box(6378137,.2),box(6378137,.1)]));await _pixel(page,report,'overlap order invariant',Math.exp(-3));
  await page.evaluate(()=>setVolumes([box(6378137,.025),box(6378137,.025),box(6378137,.025),box(6378137,.025)]));await _pixel(page,report,'four-medium native capacity',Math.exp(-1));
  await page.evaluate(()=>{const b=box();b.modelMatrix=m.Matrix4.multiplyByScale(b.modelMatrix,new m.Cartesian3(2,1,1),new m.Matrix4());return setVolumes([b]);});await _pixel(page,report,'scaled matrix retains world-metre extinction',Math.exp(-2));
  await page.evaluate(()=>setVolumes([box(6378137,.1,[.5,.5,.5])],{light:{kind:'directional',direction:[-1,0,0],illuminanceLux:4*Math.PI},naturalLighting:{exposureEV100:0,moonIlluminanceLux:0}}));
  await _pixel(page,report,'isotropic scattering',Math.exp(-1)+(1-Math.exp(-1))*.5/1.2);
  await page.evaluate(async()=>{const centre=m.Cartesian3.fromDegrees(116.3913,39.9075,2500),matrix=m.Transforms.eastNorthUpToFixedFrame(centre),eye=m.Matrix4.multiplyByPoint(matrix,new m.Cartesian3(30,0,0),new m.Cartesian3()),direction=m.Matrix4.multiplyByPointAsVector(matrix,new m.Cartesian3(-1,0,0),new m.Cartesian3()),up=m.Matrix4.multiplyByPointAsVector(matrix,new m.Cartesian3(0,0,1),new m.Cartesian3());await viewer.camera.setView({destination:eye,orientation:{direction,up}});await setVolumes([{...box(),modelMatrix:matrix}]);});await _pixel(page,report,'geographic ENU rotation and placement',Math.exp(-1));
  await page.evaluate(async()=>{const centre=42164000;await viewer.camera.setView({destination:{x:centre+30,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}});await setVolumes([box(centre,.1)]);});await _pixel(page,report,'GEO high-low placement',Math.exp(-1));
  // A 0.01m box at GEO would disappear if its low ECEF half were discarded.
  await page.evaluate(async()=>{const centre=42164000.125;await viewer.camera.setView({destination:{x:centre+.03,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}});await setVolumes([box(centre,100,[0,0,0],[.01,10,10])]);});await _pixel(page,report,'GEO centimetre interval',Math.exp(-1));
  report.rejections=await page.evaluate(async()=>{const results=[];for(const action of [()=>viewer.scene.updateAntiAliasingConfiguration({mode:'taa'}),()=>viewer.scene.updateHdrConfiguration({enabled:false}),()=>viewer.scene.configureEnvironment({atmosphere:{enabled:true},volumes:[box()]})]){try{await action();results.push(false);}catch{results.push(true);}}return results;});assert.deepEqual(report.rejections,[true,true,true]);
  await page.evaluate(async()=>{await viewer.camera.setView({destination:{x:6378137+30,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}});await viewer.camera.setProjection({kind:'perspective',fov:Math.PI/3,near:.1,far:10000000});await setVolumes([box()]);await viewer.resize(97,97,1);});await _pixel(page,report,'resize retains volume',Math.exp(-1));
  await page.evaluate(async()=>{await viewer.scene.updateHdrConfiguration({enabled:true,pipeline:'unreal',unreal:{exposure:{physicalCamera:false}}});await readyEnvironment();});
  report.unreal=await page.evaluate(()=>probe('capture'));assert.ok(report.unreal.result[0]>0&&Number.isFinite(report.unreal.result[0]));
  const unrealRatio=report.unreal.result[0]/(2**-15/1.2);assert.ok(Math.abs(unrealRatio-Math.exp(-1))<1e-4);report.cases.push({name:'UE linear storage absorption',actual:unrealRatio,expected:Math.exp(-1)});
  await page.evaluate(async()=>{await viewer.scene.updateHdrConfiguration({enabled:true,pipeline:'cesium',cesium:{gamma:1,exposure:1,tonemapper:'REINHARD'}});await readyEnvironment();await setVolumes([]);await viewer.resize(129,129,1);});
  const restored=await page.locator('canvas').screenshot();report.restoredPngEqual=restored.equals(baselinePng);assert.ok(report.restoredPngEqual);
  report.restored=await page.evaluate(()=>probe('state'));assert.deepEqual(report.restored.resources,report.baseline.resources);
  await page.evaluate(async()=>{await viewer.scene.updateAntiAliasingConfiguration({mode:'taa'});for(let i=0;i<900;i++){const s=await viewer.inspect();if(s.antiAliasing.status==='failed')throw new Error(s.antiAliasing.error);if(s.antiAliasing.status==='ready')return;await new Promise(requestAnimationFrame);}throw new Error('TAA restoration timed out');});
  report.taaWithoutVolumes=await page.evaluate(()=>probe('frames',24));assert.deepEqual(report.taaWithoutVolumes.errors,[]);
  await page.evaluate(async()=>{await viewer.scene.updateAntiAliasingConfiguration({mode:'off'});for(let i=0;i<900;i++){const s=await viewer.inspect();if(s.antiAliasing.status==='disabled')return;await new Promise(requestAnimationFrame);}throw new Error('TAA off timed out');});
  await page.screenshot({path:resolve(output,'restored.png')});await page.evaluate(()=>viewer.destroy());report.final=await page.evaluate(()=>retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,errors:[]});
  await page.goto(host.url+'/tests/browser/volumeFoundation/index.html');await page.waitForFunction(()=>window.initialize!==undefined);await page.evaluate(()=>initialize(true,{baseColor:[1,1,1,1],maximumScreenSpaceError:8}));
  await page.evaluate(async()=>{for(let i=0;i<900;i++){const state=await viewer.inspect();if(state.globe.tilesLoaded&&state.globe.renderedTiles>0)return;await new Promise(requestAnimationFrame);}throw new Error('Real globe loading did not converge');});
  await _pixel(page,report,'ordinary globe baseline',1);
  await page.evaluate(()=>setVolumes([box(6378137-100000,.0001,[0,0,0],[10000,100000,100000])]));await _pixel(page,report,'globe completely occludes volume',1);
  await page.evaluate(()=>setVolumes([box(6378137+100000,.0001,[0,0,0],[10000,100000,100000])]));await _pixel(page,report,'volume in front of globe',Math.exp(-1));
  const terrainDepth=await page.evaluate(()=>probe('capture'));
  // The currently selected triangle mesh is the occluder,not the mathematical
  // ellipsoid. Locate its measured centre hit before centring the test medium.
  report.terrainHit={rawDepth:terrainDepth.rawDepth,x:6378137+2000000-.1/terrainDepth.rawDepth};
  await page.evaluate(x=>setVolumes([box(x,.0001,[0,0,0],[10000,100000,100000])]),report.terrainHit.x);await _pixel(page,report,'globe truncates volume interval',Math.exp(-.5));
  await page.screenshot({path:resolve(output,'globe-volume.png')});await page.evaluate(()=>viewer.destroy());report.globeFinal=await page.evaluate(()=>retired);assert.deepEqual(report.globeFinal,{textures:0,buffers:0,registry:0,errors:[]});
  // Repeat the public path using the uninstrumented,staged ordinary Worker entry.
  await page.goto(host.url+'/tests/browser/volumeFoundation/index.html');await page.waitForFunction(()=>window.initialize!==undefined);await page.evaluate(()=>initialize(false,false,true));await page.screenshot({path:resolve(output,'ordinary-worker-volume.png')});report.ordinary=await page.evaluate(()=>viewer.inspect());assert.equal(report.ordinary.environment.status,'ready');report.errors.push(...await page.evaluate(()=>errors));await page.evaluate(()=>viewer.destroy());
  report.display=await readPrimaryDisplayMode();await page.setViewportSize({width:report.display.physicalWidth,height:report.display.physicalHeight});
  await page.goto(host.url+'/examples/volumeFoundation/index.html');await page.waitForFunction(()=>window.volumeDemoReady!==undefined);await page.evaluate(()=>volumeDemoReady);
  report.example=await page.evaluate(async()=>{for(let i=0;i<1800;i++){const state=await viewer.inspect();if(state.environment.status==='failed'||state.hdr.status==='failed')throw new Error(JSON.stringify(state));if(state.environment.status==='ready'&&state.hdr.status==='ready'&&state.globe.tilesLoaded&&state.globe.renderedTiles>0){await new Promise(requestAnimationFrame);return state;}await new Promise(requestAnimationFrame);}throw new Error('Geographic example did not converge');});
  await page.screenshot({path:resolve(output,'geographic-volume-example.png')});report.errors.push(...await page.evaluate(()=>errors));await page.evaluate(()=>viewer.destroy());
  assert.deepEqual(report.errors,[]);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);if(page!==undefined){try{report.lastState=await page.evaluate(()=>viewer.inspect());report.pageErrors=await page.evaluate(()=>errors);await page.screenshot({path:resolve(output,'failure.png')});}catch{}}throw error;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Volume foundation: '+resolve(output,'results.json'));}
}

/** @private Compare actual native FP32 radiance with an independent homogeneous-medium oracle.
 * @param {import('playwright-core').Page} page Ordinary Viewer fixture.
 * @param {{cases:object[]}} report Retains every measured row before assertion.
 * @param {string} name Test identity.
 * @param {number} expected Closed-form centre-channel value.
 * @returns {Promise<void>} All RGB channels pass the fixed 1e-4 absolute bound.
 * @throws {Error} Actual native or numerical failure.
 */
async function _pixel(page,report,name,expected){const sample=await page.evaluate(()=>probe('capture'));report.cases.push({name,expected,actual:sample.result,serial:sample.serial,errors:sample.errors});assert.deepEqual(sample.errors,[]);for(const value of sample.result.slice(0,3))assert.ok(Math.abs(value-expected)<1e-4,JSON.stringify({name,value,expected}));}

try{await main(process.argv[2]??'tools/volumeFoundationConfig.json');}catch(error){console.error(error);process.exitCode=1;}
