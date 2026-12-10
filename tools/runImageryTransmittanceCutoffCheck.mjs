import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';

/** @private Read the Worker frame serial once at a window boundary;no observer runs inside the window.
 * @param {import('playwright-core').Page} page Measured preview. @returns {Promise<{serial:number,at:number,imagery:object,globe:object}>} Actual native snapshot. @throws Closed page.
 */
async function _snapshot(page){const state=await page.evaluate(()=>viewer.inspect());return {serial:state.frameSerial,at:Date.now(),imagery:state.imagery,globe:state.globe};}
/** @private Wait until all visible imagery and tiles are published or the bounded deadline passes.
 * @param {import('playwright-core').Page} page Measured preview. @param {number} ms Deadline. @returns {Promise<{loaded:boolean,waitedMs:number}>} Whether loading converged. @throws Closed page.
 */
async function _settle(page,ms){const start=Date.now();while(Date.now()-start<ms){const state=await page.evaluate(()=>viewer.inspect());if(state.imagery.tilesLoaded&&state.globe.tilesLoaded)return {loaded:true,waitedMs:Date.now()-start};await delay(500);}return {loaded:false,waitedMs:Date.now()-start};}
/** @private Average host-only whole-card samples inside one window. @param {{at:number,gpuPercent:number,usedMiB:number}[]} rows Sampler rows. @param {number} from Start. @param {number} to End. @returns {{samples:number,gpuPercent?:number,usedMiB?:number}} Window mean. @throws Never.
 */
function _gpu(rows,from,to){const inside=rows.filter(row=>row.at>=from&&row.at<=to);if(inside.length===0)return {samples:0};return {samples:inside.length,gpuPercent:inside.reduce((a,b)=>a+b.gpuPercent,0)/inside.length,usedMiB:Math.max(...inside.map(row=>row.usedMiB))};}
/** @private Measure real new frames over one window. @param {{serial:number,at:number}} a Start. @param {{serial:number,at:number}} b End. @returns {number} Frames per second. @throws Never.
 */
function _fps(a,b){return 1000*(b.serial-a.serial)/(b.at-a.at);}
/** @private Drive the same real mouse drag trajectory for every moving window. @param {import('playwright-core').Page} page Preview. @param {{width:number,height:number}} size Viewport. @param {number} ms Duration. @returns {Promise<void>} Drag released. @throws Closed page.
 */
async function _drag(page,size,ms){const cx=size.width/2,cy=size.height/2,radius=Math.min(size.width,size.height)*.12,start=Date.now();await page.mouse.move(cx+radius,cy);await page.mouse.down();for(let step=0;Date.now()-start<ms;step++){const angle=step*0.05;await page.mouse.move(cx+radius*Math.cos(angle),cy+radius*Math.sin(angle));await delay(8);}await page.mouse.up();}
/** @private Compare two screenshots in a separate page. @param {import('playwright-core').Browser} browser Owner. @param {Buffer} a First PNG. @param {Buffer} b Second PNG. @returns {Promise<{pixels:number,changed:number,maximum:number,meanAbsolute:number}>} Per-channel RGB difference. @throws Decode failure.
 */
async function _compare(browser,a,b){const page=await browser.newPage();try{return await page.evaluate(async([x,y])=>{const decode=async base64=>{const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0)),image=await createImageBitmap(new Blob([bytes],{type:'image/png'})),canvas=new OffscreenCanvas(image.width,image.height),context=canvas.getContext('2d');context.drawImage(image,0,0);return context.getImageData(0,0,image.width,image.height);};const a=await decode(x),b=await decode(y),p=a.data,q=b.data,image={width:a.width};let changed=0,maximum=0,sum=0;for(let index=0;index<p.length;index+=4){if((index/4)%image.width<520&&(index/4)/image.width<110)continue;let pixel=0;for(let channel=0;channel<3;channel++){const d=Math.abs(p[index+channel]-q[index+channel]);sum+=d;if(d>pixel)pixel=d;}if(pixel>0)changed++;if(pixel>maximum)maximum=pixel;}return {pixels:p.length/4,changed,maximum,meanAbsolute:sum/(p.length/4*3)};},[a.toString('base64'),b.toString('base64')]);}finally{await page.close();}}

/** Compare imagery transmittance cutoff off/on in one real fullscreen Scene.
 * @param {string} configPath Explicit layer count,cutoff,window order and durations.
 * @returns {Promise<void>} Saves results.json and screenshots;never changes product defaults or formal dist.
 * @throws Entry GPU load,startup failure or closed browser;partial evidence is retained.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),display=await readPrimaryDisplayMode();
  const output=resolve(c.outputDirectory,`${c.layers}layers-${new Date().toISOString().replaceAll(':','-').replaceAll('.','-')}`);await mkdir(output,{recursive:true});
  const telemetry=startWholeCardTelemetry();await telemetry.ready;await delay(2500);
  const entry=_gpu(telemetry.rows,0,Date.now());const report={scope:'diagnostic off/on imagery transmittance cutoff;not a full acceptance',layers:c.layers,cutoff:c.cutoff,display,entryGpu:entry,windows:[],errors:[]};
  assert.ok(entry.gpuPercent<c.entryGpuLimit,`Whole-card GPU ${entry.gpuPercent}% exceeds the entry limit`);
  const host=await startServer('127.0.0.1',0,'dist');let browser;
  try{
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--start-fullscreen','--window-position=0,0','--enable-unsafe-webgpu']});
    const page=await browser.newPage({viewport:{width:display.physicalWidth,height:display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.startupTimeoutMs);page.on('pageerror',error=>report.errors.push(error.message));
    await page.goto(`${host.url}/tests/browser/mapzetaHundredMovement/preview.html?layers=${c.layers}`);report.initial=await page.evaluate(()=>window.previewReady);
    report.initialLoad=await _settle(page,c.loadTimeoutMs);
    const camera=await page.evaluate(async()=>{const state=(await viewer.inspect()).camera;const v=([x,y,z])=>({x,y,z});return {destination:v(state.position),orientation:{direction:v(state.direction),up:v(state.up)}};});
    for(const [index,mode] of c.order.entries()){
      const cutoff=mode==='on'?c.cutoff:0;
      await page.evaluate(([text])=>{document.getElementById('testStatus').textContent=text;},[`透射截断对比 · ${c.layers}层 · 第${index+1}/${c.order.length}窗\n截断 ${mode==='on'?'开 (1/510)':'关'} · 2560×1440 · 目标240 FPS\n先静止5秒，再鼠标拖拽10秒`]);
      await page.evaluate(async([value,view])=>{await viewer.scene.globe.configure({imageryTransmittanceCutoff:value});await viewer.camera.setView(view);},[cutoff,camera]);
      const load=await _settle(page,c.loadTimeoutMs);await delay(c.settleMs);
      const s0=await _snapshot(page);await delay(c.stationaryMs);const s1=await _snapshot(page);
      const shot=await page.screenshot();await writeFile(`${output}/window${index+1}-${mode}.png`,shot);
      const m0=await _snapshot(page);await _drag(page,{width:display.physicalWidth,height:display.physicalHeight},c.movingMs);const m1=await _snapshot(page);
      const record={index:index+1,mode,cutoff,load,stationary:{fps:_fps(s0,s1),frames:s1.serial-s0.serial,gpu:_gpu(telemetry.rows,s0.at,s1.at),imagery:s1.imagery},moving:{fps:_fps(m0,m1),frames:m1.serial-m0.serial,gpu:_gpu(telemetry.rows,m0.at,m1.at),imagery:m1.imagery}};
      report.windows.push(record);await writeFile(`${output}/results.json`,JSON.stringify(report,null,2)+'\n');
      console.log(JSON.stringify({window:record.index,mode,loaded:load.loaded,stationaryFps:record.stationary.fps.toFixed(1),stationaryGpu:record.stationary.gpu.gpuPercent?.toFixed(1),movingFps:record.moving.fps.toFixed(1),movingGpu:record.moving.gpu.gpuPercent?.toFixed(1),drawn:record.stationary.imagery.drawnTileLayers,occluded:record.stationary.imagery.occludedTileLayers}));
    }
    const shots=[];for(const record of report.windows)shots.push({mode:record.mode,bytes:await readFile(`${output}/window${record.index}-${record.mode}.png`)});
    const off=shots.filter(shot=>shot.mode==='off'),on=shots.filter(shot=>shot.mode==='on');report.pixels={offVsOff:await _compare(browser,off[0].bytes,off[1].bytes),onVsOn:await _compare(browser,on[0].bytes,on[1].bytes),offVsOn:await _compare(browser,off[0].bytes,on[0].bytes)};
    report.status='completed';
  }catch(error){report.status='failed';report.errors.push(String(error?.stack??error));throw error;}
  finally{if(browser?.isConnected())await browser.close();telemetry.child.kill();await telemetry.done;await writeFile(`${output}/results.json`,JSON.stringify(report,null,2)+'\n');await closeServer(host.server);console.log('RESULTS '+output);}
}
if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)try{await main(process.argv[2]??'tools/imageryTransmittanceCutoffCheckConfig.json');}catch(error){console.error(error);process.exitCode=1;}
