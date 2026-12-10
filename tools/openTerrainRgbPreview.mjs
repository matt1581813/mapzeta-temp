import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Open one interactive terrain preview using the configured staged SDK and ordinary Worker entries.
 * @param {string} configPath Existing build/browser/server configuration; terrainRgbLive selects the real MapLibre source.
 * @returns {Promise<void>} Completion when the user closes this preview; the server retires with it.
 * @throws {Error} Actual configuration, port, browser or Viewer initialization failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/terrainObject/preview',new Date().toISOString().replaceAll(':','-'));
  await mkdir(output,{recursive:true});
  const host=await startServer(config.server.hostname,config.server.port,config.build.outputDirectory);let browser;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:false,args:['--start-maximized','--js-flags=--max-old-space-size=2048']});
    const page=await browser.newPage({viewport:null});
    /** Closing the preview page ends the owning browser too, even when Chrome keeps an automation process alive after its last window closes. */
    const closed=new Promise(resolveClose=>{page.once('close',resolveClose);browser.once('disconnected',resolveClose);});
    /** Record actual page failures without introducing a Worker polling loop. */
    page.on('pageerror',error=>process.stderr.write(error.stack+'\n'));
    const url=host.url+'/tests/browser/terrainRgb/index.html';
    await page.goto(url);await page.waitForFunction(()=>window.initialize!==undefined);
    /** Ordinary public initialization consumes the independently created source; the interactive preview defaults to native TAA under enabled Cesium HDR. */
    await page.evaluate(async live=>{await window.initialize({width:innerWidth,height:innerHeight,probe:false,live});await window.viewer.resize(innerWidth,innerHeight,devicePixelRatio);await window.viewer.scene.updateAntiAliasingConfiguration({mode:'taa'});document.getElementById('label').textContent='地形预览 · '+(live?'MapLibre Alps':'Analytic DEM')+' · Terrain-RGB · Cesium HDR · TAA · 0 影像层';},config.tests.terrainRgbLive===true);
    process.stdout.write('Opened terrain preview: '+url+'\nEvidence: '+output+'\n');
    // One bounded observation documents what was actually shown; this is not a live-service acceptance or performance run.
    await page.waitForTimeout(12000);
    const state=await page.evaluate(async()=>({snapshot:await window.viewer.inspect(),errors:window.errors,dimensions:{width:innerWidth,height:innerHeight,pixelRatio:devicePixelRatio}}));
    await writeFile(resolve(output,'initialState.json'),JSON.stringify({url,pid:process.pid,configuration:configPath,...state},null,2)+'\n');
    await page.locator('canvas').screenshot({path:resolve(output,'terrain.png')});
    process.stdout.write('Saved initial preview state; keeping the window open for user interaction.\n');
    await closed;
  }finally{if(browser?.isConnected())await browser.close();await closeServer(host.server);}
}

try{await main(process.argv[2]??'tools/terrainRgbLiveConfig.json');}catch(error){console.error(error);process.exitCode=1;}
