import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** @private Compare every presented channel, allowing only the existing sub-byte blue-noise quantization phase.
 * @param {string} left Raw RGBA file from the actual canvas screenshot.
 * @param {string} right Corresponding reference RGBA file.
 * @returns {Promise<{maximum:number,mean:number}>} Full-image byte difference, never a center-only comparison.
 * @throws {Error} Any difference larger than one 8-bit level; output dither varies by less than one level between frames.
 */
async function _comparePixels(left,right){const [a,b]=await Promise.all([readFile(left),readFile(right)]);assert.equal(a.length,b.length);let maximum=0,sum=0;for(let i=0;i<a.length;i++){const difference=Math.abs(a[i]-b[i]);maximum=Math.max(maximum,difference);sum+=difference;}assert.ok(maximum<=1,JSON.stringify({left,right,maximum}));return {maximum,mean:sum/a.length};}

/** Verify deferred imagery against eager pixels using the actual Viewer, both Workers and public HDR transitions.
 * @param {string} configPath JSON with outputDirectory and optional reference result path.
 * @returns {Promise<void>} Source-bound native screenshots, pixel hashes and final resource counts.
 * @throws {Error} Native, pixel, convergence, lifetime or finite-watchdog failure; evidence is retained.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),output=resolve(c.outputDirectory);
  await mkdir(output,{recursive:true});const report={status:'running',errors:[],cases:[]};let browser,host,http,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{'ordinaryUnrealHdr/sceneWorker':'tests/browser/ordinaryUnrealHdr/sceneWorker.ts','ordinaryUnrealHdr/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runDeferredImageryAcceptance.mjs','tests/browser/ordinaryUnrealHdr/index.html'])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});
    await writeFile(resolve(output,'identity.json'),JSON.stringify({sources},null,2));
    host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},120000);
    const page=await browser.newPage({viewport:{width:256,height:256},deviceScaleFactor:1});page.on('pageerror',error=>report.errors.push(error.message));
    await page.goto(host.url+'/tests/browser/ordinaryUnrealHdr/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
    // High-frequency, opaque source bytes exercise minification and reprojection rather than a constant-color substitute.
    const png=Buffer.from(await page.evaluate(async()=>{const canvas=new OffscreenCanvas(64,64),ctx=canvas.getContext('2d');for(let y=0;y<64;y++)for(let x=0;x<64;x++){ctx.fillStyle=(x+y)%2?'rgb(224,48,80)':'rgb(32,160,224)';ctx.fillRect(x,y,1,1);}return Array.from(new Uint8Array(await(await canvas.convertToBlob()).arrayBuffer()));}));
    await writeFile(resolve(output,'input.png'),png);let requests=0;http=createServer((request,response)=>{requests++;response.setHeader('Access-Control-Allow-Origin','*');response.writeHead(200,{'Content-Type':'image/png'}).end(png);});await new Promise(done=>http.listen(0,'127.0.0.1',done));
    const origin='http://127.0.0.1:'+http.address().port;
    for(const scheme of ['geographic','web-mercator']){
      await page.evaluate(async({origin,scheme})=>{const initial=await window.initialize();await window.ready(initial.hdr);const layer=await window.viewer.scene.imageryLayers.add({source:{type:'url-template',url:origin+'/'+scheme+'/{z}/{x}/{y}.png',tilingScheme:scheme,maximumLevel:0},alpha:1});await layer.readyPromise;for(let turn=0;turn<800;turn++){const state=await window.viewer.inspect();if(state.imagery.tilesLoaded&&state.globe.tilesLoaded)return;await window.waitFrames(1);}throw new Error('Imagery did not converge');},{origin,scheme});
      const row={scheme,phases:[]};report.cases.push(row);const loadedRequests=requests;
      for(const [name,patch]of [['unreal',undefined],['raw',{enabled:false}],['cesium',{enabled:true,pipeline:'cesium',cesium:{gamma:2.2,exposure:1,tonemapper:'REINHARD'}}],['unreal-restored',{enabled:true,pipeline:'unreal'}],['raw-restored',{enabled:false}]]){
        if(patch!==undefined)await page.evaluate(patch=>window.updateHdr(patch),patch);
        await page.evaluate(()=>window.waitFrames(8));const state=await page.evaluate(()=>window.observe('state'));
        const screenshot=await page.locator('canvas').screenshot({path:resolve(output,scheme+'-'+name+'.png')});
        const pixels=await page.evaluate(async base64=>{const img=new Image();img.src='data:image/png;base64,'+base64;await img.decode();const canvas=new OffscreenCanvas(img.width,img.height),ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);const bytes=ctx.getImageData(0,0,img.width,img.height).data;return {sha256:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join(''),rgba:Array.from(bytes),center:Array.from(ctx.getImageData(img.width/2,img.height/2,1,1).data)};},screenshot.toString('base64'));
        const pixelFile=resolve(output,scheme+'-'+name+'.rgba');await writeFile(pixelFile,Buffer.from(pixels.rgba));delete pixels.rgba;
        assert.ok(pixels.center.slice(0,3).some(value=>value>8),'Actual source must be visible');row.phases.push({name,pixels,pixelFile,serial:state.serial,resources:state.resources,pool:state.pool});assert.equal(requests,loadedRequests,'A color switch must reuse downloaded pixels');
      }
      row.restoration=[await _comparePixels(row.phases[0].pixelFile,row.phases[3].pixelFile),await _comparePixels(row.phases[1].pixelFile,row.phases[4].pixelFile)];
      const before=await page.evaluate(()=>window.observe('state'));await page.evaluate(()=>window.waitFrames(24));const after=await page.evaluate(()=>window.observe('state'));assert.ok(after.serial>=before.serial+24);for(const field of ['textures','views','groups','buffers'])assert.equal(after.counts[field],before.counts[field],field);
      await page.evaluate(async()=>{await window.viewer.scene.globe.remove();await window.waitFrames(3);});row.final=await page.evaluate(()=>window.observe('state'));assert.deepEqual(row.final.resources,{textures:0,buffers:0,registry:0});
      report.errors.push(...await page.evaluate(()=>window.errors));assert.deepEqual(report.errors,[]);await page.evaluate(()=>window.viewer.destroy());
    }
    if(c.reference!==undefined){const reference=JSON.parse(await readFile(c.reference,'utf8'));assert.equal(reference.status,'passed');report.pixelComparisons=[];for(let i=0;i<report.cases.length;i++)for(let j=0;j<report.cases[i].phases.length;j++)report.pixelComparisons.push({scheme:report.cases[i].scheme,phase:report.cases[i].phases[j].name,...await _comparePixels(report.cases[i].phases[j].pixelFile,reference.cases[i].phases[j].pixelFile)});report.reference=c.reference;}
    report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');await browser?.close();if(http!==undefined)await closeServer(http);if(host!==undefined)await closeServer(host.server);console.log('Deferred imagery acceptance: '+resolve(output,'results.json'));}
}
try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
